package k8s

import (
	"encoding/json"
	"fmt"
	"maps"
	"os"
	"slices"
	"strings"
	"sync/atomic"
	"time"

	"github.com/prometheus/client_golang/prometheus"
	"github.com/prometheus/client_golang/prometheus/promauto"
	cfg "ucloud.dk/pkg/config"
	"ucloud.dk/pkg/controller"
	"ucloud.dk/pkg/integrations/k8s/containers"
	"ucloud.dk/pkg/integrations/k8s/filesystem"
	"ucloud.dk/pkg/integrations/k8s/kubevirt"
	"ucloud.dk/pkg/integrations/k8s/shared"
	db "ucloud.dk/shared/pkg/database"
	"ucloud.dk/shared/pkg/rpc"

	k8score "k8s.io/api/core/v1"
	k8sresource "k8s.io/apimachinery/pkg/api/resource"
	apm "ucloud.dk/shared/pkg/accounting"
	fnd "ucloud.dk/shared/pkg/foundation"
	"ucloud.dk/shared/pkg/log"
	orc "ucloud.dk/shared/pkg/orchestrators"
	"ucloud.dk/shared/pkg/util"
)

var nextAccounting time.Time
var nextMountReport time.Time
var nextPublicLinkReconcile time.Time

// NOTE(Dan): This must only be used by code invoked from the goroutine in loopMonitoring. None of the code is
// thread-safe.

var schedulers = map[string]*Scheduler{}
var schedulerStatus = atomic.Pointer[map[apm.ProductReference]util.Option[orc.JobQueueStatus]]{}

func getScheduler(category string, group string) (*Scheduler, bool) {
	schedKey, ok := schedulerName(category, group)
	if !ok {
		return nil, false
	}

	existing, ok := schedulers[schedKey]
	if !ok {
		schedulers[schedKey] = NewScheduler(schedKey)
		existing, ok = schedulers[schedKey]
	}
	return existing, ok
}

func getSchedulerByJob(job *orc.Job) (*Scheduler, bool) {
	product := job.Specification.Product
	_, isIApp := controller.IntegratedApplications[product.Category]
	if isIApp {
		return getScheduler(product.Category, product.Category)
	} else {
		_, group, _, ok := shared.ServiceConfig.Compute.ResolveMachine(product.Id, product.Category)
		if !ok {
			return nil, false
		}
		return getScheduler(product.Category, group.GroupName)
	}
}

type jobGang struct {
	replicaState map[int]shared.JobReplicaState
}

type jobTracker struct {
	batch                *controller.JobUpdateBatch
	jobs                 map[string]*orc.Job
	gangs                map[string]jobGang
	terminationRequested []string
	cleanupWithoutDelete []string
	nodeAssignments      map[string]map[string]util.Empty
	nodeEvents           map[string]string
	nodeEventJobs        map[string]map[string]util.Empty
}

var jobStateRankings = map[orc.JobState]int{
	orc.JobStateRunning:   0,
	orc.JobStateInQueue:   1,
	orc.JobStateSuspended: 2,
	orc.JobStateSuccess:   3,
	orc.JobStateExpired:   4,
	orc.JobStateFailure:   5,
}

func (t *jobTracker) AddUpdate(id string, update orc.JobUpdate) {
	t.batch.AddUpdate(orc.ResourceUpdateAndId[orc.JobUpdate]{
		Id:     id,
		Update: update,
	})
}

func (t *jobTracker) TrackState(state shared.JobReplicaState) bool {
	job, ok := t.jobs[state.Id]
	if !ok {
		log.Info("Unknown job with TrackState: %v", state.Id)
		return false
	}

	sched, ok := getSchedulerByJob(job)
	if !ok {
		log.Info("Unknown scheduler for job: %v", state.Id)
		return false
	}

	gang, ok := t.gangs[state.Id]
	if !ok {
		gang.replicaState = map[int]shared.JobReplicaState{}
		t.gangs[state.Id] = gang
	}

	assigned := state.Node.Present && state.Node.Value != ""
	allocated := state.State == orc.JobStateRunning || state.State == orc.JobStateInQueue
	if assigned && allocated {
		sched.RegisterRunningReplica(state.Id, state.Rank, shared.JobDimensions(job), state.Node.Value, nil,
			timeAllocationOrDefault(job.Specification.TimeAllocation))
		if state.CpuRequestMillis.Present {
			for i := range sched.Replicas {
				replica := &sched.Replicas[i]
				if replica.JobId == state.Id && replica.Rank == state.Rank {
					replica.CpuMillis = state.CpuRequestMillis.Value
				}
			}
		}
	}
	if state.Node.Present && state.State != orc.JobStateInQueue {
		assigned := t.nodeAssignments[state.Node.Value]
		if assigned == nil {
			assigned = map[string]util.Empty{}
			t.nodeAssignments[state.Node.Value] = assigned
		}
		assigned[state.Id] = util.Empty{}
		if state.State.IsFinal() {
			// Keep the node event as the terminal update's visible status. Otherwise
			// Kubernetes' generic exit code overwrites the maintenance explanation.
			if message, ok := t.takeNodeEvent(state.Node.Value, state.Id); ok {
				state.Status = util.OptValue(message)
			} else if lifecycle, ok := nodeLifecycles[state.Node.Value]; ok && lifecycle.cordoned &&
				state.State == orc.JobStateFailure && state.Status.Present &&
				strings.Contains(state.Status.Value, "exit code 255") {
				// Kubernetes commonly reports a node shutdown as exit code 255. When
				// we observed the node was cordoned, this is a maintenance interruption.
				state.Status = util.OptValue("The node running this job was taken offline for maintenance. The job may have been terminated.")
			}
		}
	}

	gang.replicaState[state.Rank] = state

	if len(gang.replicaState) >= job.Specification.Replicas {
		var allNodes []string
		reportNodes := true

		// The overall job uses a state equivalent to the state of the most important state in the gang
		var stateToReport shared.JobReplicaState
		bestRank := -1
		for i := 0; i < job.Specification.Replicas; i++ {
			thisState := gang.replicaState[i]
			thisRank := jobStateRankings[thisState.State]
			if thisRank > bestRank {
				stateToReport = thisState
				bestRank = thisRank
			}

			reportNodes = reportNodes && thisState.Node.Present
			allNodes = append(allNodes, thisState.Node.Value)
		}

		if reportNodes {
			t.batch.TrackAssignedNodes(state.Id, allNodes)
		}

		if bestRank >= 0 {
			return t.batch.TrackState(stateToReport.Id, stateToReport.State, stateToReport.Status)
		} else {
			return false
		}
	} else {
		// NOTE(Dan): If a job doesn't TrackState for all ranks, then we are in one of two cases:
		//
		// 1. Not all jobs are ready yet. The JobUpdateBatch will allow this state for up to 5 minutes, after this
		//    the job automatically fails. This shouldn't be a problem in practice since it usually doesn't take long
		//    to create the resources in Kubernetes. The pods don't have to start before they report TrackState, they
		//    just have to exist in Kubernetes.
		// 2. One of the ranks have finished. In this case we want JobUpdateBatch to kill the job since we only want
		//    jobs to run if the entire gang is running.
	}

	return true
}

func (t *jobTracker) PreserveState(jobId string) {
	t.batch.PreserveState(jobId)
}

func (t *jobTracker) takeNodeEvent(nodeName, jobID string) (string, bool) {
	message, affected := t.nodeEvents[nodeName]
	if !affected {
		return "", false
	}
	warned := t.nodeEventJobs[nodeName]
	if warned == nil {
		warned = map[string]util.Empty{}
		t.nodeEventJobs[nodeName] = warned
	}
	if _, sent := warned[jobID]; sent {
		return "", false
	}
	warned[jobID] = util.Empty{}
	return message, true
}

func (t *jobTracker) warnForNode(nodeName, jobID string) {
	if message, ok := t.takeNodeEvent(nodeName, jobID); ok {
		t.AddUpdate(jobID, orc.JobUpdate{Status: util.OptValue(message)})
	}
}

func (t *jobTracker) RequestCleanup(jobId string) {
	if !slices.Contains(t.terminationRequested, jobId) {
		t.terminationRequested = append(t.terminationRequested, jobId)
	}
}

func (t *jobTracker) RequestCleanupWithoutResourceDeletion(jobId string) {
	if !slices.Contains(t.cleanupWithoutDelete, jobId) {
		t.cleanupWithoutDelete = append(t.cleanupWithoutDelete, jobId)
	}
}

func timeAllocationOrDefault(alloc util.Option[orc.SimpleDuration]) orc.SimpleDuration {
	return alloc.GetOrDefault(orc.SimpleDuration{
		Hours:   24 * 365,
		Minutes: 0,
		Seconds: 0,
	})
}

func jobWithTransientApiServers(job *orc.Job, data any) *orc.Job {
	transientJob, ok := data.(*orc.Job)
	if !ok || transientJob == nil {
		return job
	}

	var apiServers []orc.AppParameterValue
	for _, resource := range transientJob.Specification.Resources {
		if resource.Type != orc.AppParameterValueTypeApiServer {
			continue
		}

		found := false
		for _, existing := range job.Specification.Resources {
			if existing.Equal(resource) {
				found = true
				break
			}
		}
		if !found {
			apiServers = append(apiServers, resource)
		}
	}

	if len(apiServers) == 0 {
		return job
	}

	jobCopy := *job
	jobCopy.Specification.Resources = append(slices.Clone(job.Specification.Resources), apiServers...)
	return &jobCopy
}

func vmDetachLockedResources(job *orc.Job) (int, *util.HttpError) {
	mountedDrives := MountedDrives(job)
	lockedDrives := map[string]util.Empty{}

	for _, mount := range mountedDrives {
		if mount.DriveInvalid {
			continue
		}

		if !controller.DriveCanUse(job.Owner, mount.Drive.Id, mount.ReadOnly) ||
			controller.ResourceIsLocked(mount.RealDrive.Resource, mount.RealDrive.Specification.Product) {
			lockedDrives[mount.Drive.Id] = util.Empty{}
		}
	}

	updatedJob := *job
	updatedJob.Specification.Resources = slices.Clone(job.Specification.Resources)

	detachedCount := 0
	for _, resource := range job.Specification.Resources {
		shouldDetach := false

		switch resource.Type {
		case orc.AppParameterValueTypeFile:
			driveId, ok := filesystem.DriveIdFromUCloudPath(resource.Path)
			if !ok {
				continue
			}

			_, shouldDetach = lockedDrives[driveId]

		case orc.AppParameterValueTypeNetwork,
			orc.AppParameterValueTypeIngress,
			orc.AppParameterValueTypeLicense,
			orc.AppParameterValueTypePrivateNetwork,
			orc.AppParameterValueTypeUCloudNetwork:
			accessible, _, _ := controller.JobResourceIsAccessible(job.Owner, resource)
			shouldDetach = !accessible

		default:
			shouldDetach = false
		}

		if !shouldDetach {
			continue
		}

		herr := detachResource(&updatedJob, resource)
		if herr != nil {
			return detachedCount, herr
		}

		detachedCount++
		var newResources []orc.AppParameterValue
		for _, item := range updatedJob.Specification.Resources {
			if !item.Equal(resource) {
				newResources = append(newResources, item)
			}
		}
		updatedJob.Specification.Resources = newResources
	}

	if detachedCount > 0 {
		controller.JobTrackNew(updatedJob)
		_ = controller.JobTrackRawUpdates([]orc.ResourceUpdateAndId[orc.JobUpdate]{
			{
				Id: updatedJob.Id,
				Update: orc.JobUpdate{
					ResourceList: util.OptValue(updatedJob.Specification.Resources),
				},
			},
		})
	}

	return detachedCount, nil
}

// initJobQueue will initialize the queue with jobs which were in the queue when the integration module was last
// shutdown.
func initJobQueue() {
	jobs := controller.JobsListServer()
	for _, job := range jobs {
		if job.Status.State == orc.JobStateInQueue {
			if !initScriptImagesRecover(job) {
				shared.RequestSchedule(job)
			}
		}
	}
}

var didNotifyUnableToSchedule = map[string]util.Empty{}

type nodeLifecycle struct {
	uid       string
	cordoned  bool
	available bool
	present   bool
	warned    bool
}

type nodeLifecycleEvent struct {
	nodeName string
	message  string
}

var nodeLifecycles = map[string]nodeLifecycle{}
var nodeLifecyclesLoaded bool
var nodeLifecycleDirty bool

func loadNodeLifecycles() {
	if nodeLifecyclesLoaded {
		return
	}
	type row struct {
		NodeName  string
		NodeUid   string
		Cordoned  bool
		Available bool
	}
	for _, persisted := range db.NewTx(func(tx *db.Transaction) []row {
		return db.Select[row](tx, "select node_name, node_uid, cordoned, available from k8s.node_lifecycles", db.Params{})
	}) {
		nodeLifecycles[persisted.NodeName] = nodeLifecycle{uid: persisted.NodeUid, cordoned: persisted.Cordoned, available: persisted.Available}
	}
	nodeLifecyclesLoaded = true
}

func persistNodeLifecycles() {
	if !nodeLifecycleDirty {
		return
	}
	db.NewTx0(func(tx *db.Transaction) {
		for name, lifecycle := range nodeLifecycles {
			db.Exec(tx, `
				insert into k8s.node_lifecycles(node_name, node_uid, cordoned, available)
				values (:node_name, :node_uid, :cordoned, :available)
				on conflict (node_name) do update set
					node_uid = excluded.node_uid,
					cordoned = excluded.cordoned,
					available = excluded.available,
					cordon_changed_at = case when k8s.node_lifecycles.cordoned <> excluded.cordoned then now() else k8s.node_lifecycles.cordon_changed_at end,
					availability_changed_at = case when k8s.node_lifecycles.available <> excluded.available then now() else k8s.node_lifecycles.availability_changed_at end,
					maintenance_generation = case when not k8s.node_lifecycles.cordoned and excluded.cordoned then k8s.node_lifecycles.maintenance_generation + 1 else k8s.node_lifecycles.maintenance_generation end
			`, db.Params{"node_name": name, "node_uid": lifecycle.uid, "cordoned": lifecycle.cordoned, "available": lifecycle.available})
		}
	})
	nodeLifecycleDirty = false
}

func nodeAvailability(node *k8score.Node) bool {
	for _, condition := range node.Status.Conditions {
		if condition.Type == k8score.NodeReady {
			return condition.Status == k8score.ConditionTrue
		}
	}
	return false
}

// observeNodeLifecycles operates on the physical informer snapshot, before a node
// can be expanded into several scheduler categories in development mode.
func observeNodeLifecycles(nodeList []*k8score.Node) []nodeLifecycleEvent {
	seen := map[string]util.Empty{}
	var events []nodeLifecycleEvent
	for _, node := range nodeList {
		seen[node.Name] = util.Empty{}
		uid := string(node.UID)
		available := nodeAvailability(node)
		previous, known := nodeLifecycles[node.Name]
		if !known || previous.uid != uid {
			nodeLifecycles[node.Name] = nodeLifecycle{uid: uid, cordoned: node.Spec.Unschedulable, available: available, present: true}
			nodeLifecycleDirty = true
			continue
		}

		current := previous
		current.cordoned = node.Spec.Unschedulable
		current.available = available
		current.present = true
		if !previous.cordoned && current.cordoned {
			events = append(events, nodeLifecycleEvent{node.Name,
				"The node running this job has been paused for maintenance. The job is still running, but it may be interrupted when the node is taken offline."})
			current.warned = true
		}
		if previous.available && !current.available {
			if previous.cordoned {
				events = append(events, nodeLifecycleEvent{node.Name,
					"The node running this job was taken offline for maintenance. The job may have been terminated."})
			} else {
				events = append(events, nodeLifecycleEvent{node.Name,
					"The machine running this job is no longer available. The job may have been terminated."})
			}
			current.warned = true
		}
		if previous.cordoned && !current.cordoned && previous.warned {
			events = append(events, nodeLifecycleEvent{node.Name, "The node running this job is available again."})
			current.warned = false
		} else if !previous.available && current.available && previous.warned {
			events = append(events, nodeLifecycleEvent{node.Name, "The machine running this job is available again."})
			current.warned = false
		}
		nodeLifecycles[node.Name] = current
		if current != previous {
			nodeLifecycleDirty = true
		}
	}

	for name, previous := range nodeLifecycles {
		if _, ok := seen[name]; ok || !previous.present {
			continue
		}
		current := previous
		current.present = false
		current.available = false
		if previous.available {
			message := "The machine running this job is no longer available. The job may have been terminated."
			if previous.cordoned {
				message = "The node running this job was taken offline for maintenance. The job may have been terminated."
			}
			events = append(events, nodeLifecycleEvent{name, message})
			current.warned = true
		}
		nodeLifecycles[name] = current
		nodeLifecycleDirty = true
	}
	return events
}

func publishNodeLifecycleEvents(tracker *jobTracker, events []nodeLifecycleEvent) {
	for _, event := range events {
		for jobID := range tracker.nodeAssignments[event.nodeName] {
			tracker.warnForNode(event.nodeName, jobID)
		}
	}
}

func loopMonitoring() {
	timerTotal := util.NewTimer()
	defer func() {
		metricMonitoring.WithLabelValues("Total").Observe(timerTotal.Mark().Seconds())
	}()

	timer := util.NewTimer()
	now := time.Now()
	var nodeLifecycleEvents []nodeLifecycleEvent

	// NOTE(Dan): Node monitoring must go before job monitoring such that the scheduler knows about the nodes before
	// it knows about running replicas.
	{
		timer.Mark()

		loadNodeLifecycles()
		nodeList := nodes.List()
		nodeLifecycleEvents = observeNodeLifecycles(nodeList)
		persistNodeLifecycles()

		if util.DevelopmentModeEnabled() && len(nodeList) == 1 {
			baseNode := nodeList[0]
			nodeList = []*k8score.Node{}

			for category, _ := range shared.ServiceConfig.Compute.Machines {
				normalMachine := *baseNode
				normalMachine.Labels = maps.Clone(normalMachine.Labels)
				normalMachine.Labels["ucloud.dk/machine"] = category
				nodeList = append(nodeList, &normalMachine)
				break
			}

			if shared.ServiceConfig.Compute.Syncthing.Enabled {
				syncthingNode := *nodeList[0]
				syncthingNode.Labels = maps.Clone(syncthingNode.Labels)
				syncthingNode.Labels["ucloud.dk/machine"] = "syncthing"
				nodeList = append(nodeList, &syncthingNode)
			}

			if shared.ServiceConfig.Compute.IntegratedTerminal.Enabled {
				syncthingNode := *nodeList[0]
				syncthingNode.Labels = maps.Clone(syncthingNode.Labels)
				syncthingNode.Labels["ucloud.dk/machine"] = "terminal"
				nodeList = append(nodeList, &syncthingNode)
			}
		}

		length := len(nodeList)
		for i := 0; i < length; i++ {
			node := nodeList[i]
			catGroups := nodeCategories(node)
			for _, catGroup := range catGroups {
				sched, ok := getScheduler(catGroup.Category, catGroup.Group)
				if !ok {
					continue
				}

				k8sCapacity := node.Status.Capacity
				k8sAllocatable := node.Status.Allocatable

				gpuResourceTypes := shared.GpuResourceTypesForCategory(catGroup.Category)

				capacity := shared.SchedulerDimensions{
					CpuMillis:     int(k8sCapacity.Cpu().MilliValue()),
					MemoryInBytes: int(k8sCapacity.Memory().Value()),
					Resources:     map[string]int{},
				}

				limits := shared.SchedulerDimensions{
					CpuMillis:     int(k8sAllocatable.Cpu().MilliValue()),
					MemoryInBytes: int(k8sAllocatable.Memory().Value()),
					Resources:     map[string]int{},
				}

				for _, gpuResourceType := range gpuResourceTypes {
					gpuCap := k8sCapacity.Name(k8score.ResourceName(gpuResourceType), k8sresource.DecimalSI)
					if gpuCap != nil {
						capacity.Resources[gpuResourceType] = int(gpuCap.Value())
					}

					gpuLim := k8sAllocatable.Name(k8score.ResourceName(gpuResourceType), k8sresource.DecimalSI)
					if gpuLim != nil {
						limits.Resources[gpuResourceType] = int(gpuLim.Value())
					}
				}

				rdmaResource := shared.PrivateNetworkRdmaResourceName()
				if rdmaResource != "" && shared.PrivateNetworkInfinibandNodeValid(node) {
					rdmaCap := k8sCapacity.Name(k8score.ResourceName(rdmaResource), k8sresource.DecimalSI)
					if rdmaCap != nil {
						capacity.Resources[rdmaResource] = int(rdmaCap.Value())
					}

					rdmaLim := k8sAllocatable.Name(k8score.ResourceName(rdmaResource), k8sresource.DecimalSI)
					if rdmaLim != nil {
						limits.Resources[rdmaResource] = int(rdmaLim.Value())
					}
				}

				_, isMachineCategory := shared.ServiceConfig.Compute.Machines[catGroup.Category]
				if isMachineCategory {
					limits.CpuMillis = max(0, limits.CpuMillis-shared.SystemReservedCpuMillisForCategory(catGroup.Category))
				}

				for _, cond := range node.Status.Conditions {
					setLimitsToZero := false
					status := cond.Status

					switch cond.Type {
					case k8score.NodeReady:
						setLimitsToZero = status == k8score.ConditionFalse || status == k8score.ConditionUnknown
					case k8score.NodeMemoryPressure:
						setLimitsToZero = status == k8score.ConditionTrue
					case k8score.NodeDiskPressure:
						setLimitsToZero = status == k8score.ConditionTrue
					case k8score.NodePIDPressure:
						setLimitsToZero = status == k8score.ConditionTrue
					case k8score.NodeNetworkUnavailable:
						setLimitsToZero = status == k8score.ConditionTrue
					}

					if setLimitsToZero {
						limits.CpuMillis = 0
						limits.MemoryInBytes = 0
						limits.Resources = map[string]int{}
						break
					}
				}

				capacity.CpuMillis = max(0, capacity.CpuMillis)
				limits.CpuMillis = max(0, limits.CpuMillis)

				sched.RegisterNode(node.Name, capacity, limits, node.Spec.Unschedulable)
				sched.Nodes[node.Name].ScaleCpuRequests = isMachineCategory
				sched.Nodes[node.Name].CpuBudgetMillis = limits.CpuMillis
			}
		}

		for _, sched := range schedulers {
			sched.PruneNodes()
		}

		metricMonitoring.WithLabelValues("Nodes").Observe(timer.Mark().Seconds())
	}

	// Job monitoring
	// -----------------------------------------------------------------------------------------------------------------
	timer.Mark()
	activeJobs := controller.JobRetrieveAll()
	tracker := &jobTracker{
		batch:           controller.JobUpdatesBegin(),
		gangs:           map[string]jobGang{},
		nodeAssignments: map[string]map[string]util.Empty{},
		nodeEvents:      map[string]string{},
		nodeEventJobs:   map[string]map[string]util.Empty{},
	}
	for _, event := range nodeLifecycleEvents {
		tracker.nodeEvents[event.nodeName] = event.message
	}

	tracker.jobs = activeJobs
	metricMonitoring.WithLabelValues("ActiveJobs").Observe(timer.Mark().Seconds())

	timer.Mark()
	entriesToRemove := shared.SwapScheduleRemoveFromQueue()
	for _, jobId := range entriesToRemove {
		job, ok := controller.JobRetrieve(jobId)
		if ok {
			sched, ok := getSchedulerByJob(job)
			if ok {
				sched.RemoveJobFromQueue(jobId)
			}
		}
		shared.ClearScheduleCancellation(jobId)
	}
	metricMonitoring.WithLabelValues("RemoveFromQueue").Observe(timer.Mark().Seconds())

	timer.Mark()
	containerJobs := map[string]*orc.Job{}
	for jobId, job := range activeJobs {
		if backendIsContainers(job) {
			containerJobs[jobId] = job
		}
	}
	containers.Monitor(tracker, containerJobs)
	metricMonitoring.WithLabelValues("ContainerMonitor").Observe(timer.Mark().Seconds())

	shared.PrivateNetworkReconcile()

	timer.Mark()
	kubevirtJobs := map[string]*orc.Job{}
	for jobId, job := range activeJobs {
		if backendIsKubevirt(job) {
			kubevirtJobs[jobId] = job
		}
	}
	vmNodeAssignments := kubevirt.Monitor(tracker, kubevirtJobs)
	metricMonitoring.WithLabelValues("VirtualMachineMonitor").Observe(timer.Mark().Seconds())
	publishNodeLifecycleEvents(tracker, nodeLifecycleEvents)

	podUsageByNode := map[string]shared.SchedulerDimensions{}
	observedReplicas := map[schedulerReplicaKey]shared.SchedulerDimensions{}
	infrastructureCpuByNode := map[string]int{}
	schedulingPods := shared.JobPods.List()
	if shared.ServiceConfig.Compute.TaskNamespace != shared.ServiceConfig.Compute.Namespace {
		schedulingPods = append(schedulingPods, shared.BatchBackgroundPods.List()...)
	}
	for _, pod := range schedulingPods {
		if pod.Spec.NodeName == "" || pod.Status.Phase == k8score.PodSucceeded || pod.Status.Phase == k8score.PodFailed {
			continue
		}
		dimensions := schedulerPodDimensions(pod)
		usage := podUsageByNode[pod.Spec.NodeName]
		usage.Add(dimensions)
		podUsageByNode[pod.Spec.NodeName] = usage

		key, hasReplica := schedulerPodReplicaKey(pod)
		job, hasJob := activeJobs[key.JobId]
		if !hasReplica || !hasJob {
			infrastructureCpuByNode[pod.Spec.NodeName] += dimensions.CpuMillis
			continue
		}
		observed := observedReplicas[key]
		observed.Add(dimensions)
		observedReplicas[key] = observed
		sched, hasScheduler := getSchedulerByJob(job)
		if hasScheduler {
			sched.RegisterRunningReplica(key.JobId, key.Rank, shared.JobDimensions(job), key.Node, nil,
				timeAllocationOrDefault(job.Specification.TimeAllocation))
		}
		_, isMachine := shared.ServiceConfig.Compute.Machines[job.Specification.Product.Category]
		if !isMachine {
			infrastructureCpuByNode[pod.Spec.NodeName] += dimensions.CpuMillis
		}
	}

	timer.Mark()
	for _, sched := range schedulers {
		for _, node := range sched.Nodes {
			node.CpuBudgetMillis = max(0, node.Limits.CpuMillis-infrastructureCpuByNode[node.Name])
		}
		for i := range sched.Replicas {
			replica := &sched.Replicas[i]
			key := schedulerReplicaKey{
				JobId: replica.JobId,
				Rank:  replica.Rank,
				Node:  replica.Node,
			}
			if observed, ok := observedReplicas[key]; ok {
				replica.SchedulerDimensions = observed
				replica.UnobservedSince = time.Time{}
				continue
			}
			job, active := activeJobs[replica.JobId]
			if !replica.Submitted || !active || job.Status.State.IsFinal() {
				continue
			}
			state, tracked := tracker.gangs[replica.JobId].replicaState[replica.Rank]
			if tracked && (state.State.IsFinal() || state.State == orc.JobStateSuspended) {
				continue
			}
			if replica.UnobservedSince.IsZero() {
				replica.UnobservedSince = now
			}
			if now.Sub(replica.UnobservedSince) < 5*time.Minute {
				replica.LastSeen = sched.Time
				continue
			}
			var exists bool
			var err error
			if backendIsKubevirt(job) {
				exists, err = kubevirt.SchedulerPlacementExists(replica.JobId, replica.Rank)
			} else {
				exists, err = containers.SchedulerPlacementExists(replica.JobId, replica.Rank)
			}
			if err != nil {
				log.Warn("Unable to verify unobserved placement for job %s rank %d; retaining its reservation: %v", replica.JobId, replica.Rank, err)
			}
			if exists || err != nil {
				replica.LastSeen = sched.Time
				replica.UnobservedSince = now
			} else {
				replica.LastSeen = sched.Time - 1
			}
		}
		sched.PruneReplicas()

		length := len(sched.Queue)
		for i := 0; i < length; i++ {
			queueEntry := &sched.Queue[i]
			tracker.batch.TrackState(queueEntry.JobId, orc.JobStateInQueue, util.OptNone[string]())
		}
	}
	metricMonitoring.WithLabelValues("PruneAndTrack").Observe(timer.Mark().Seconds())

	timer.Mark()
	batchResults := tracker.batch.End()
	metricMonitoring.WithLabelValues("EndBatch").Observe(timer.Mark().Seconds())

	// Side-effects from job monitoring
	// -----------------------------------------------------------------------------------------------------------------
	timer.Mark()
	{
		// Lock jobs which are out of resources

		activeJobsAfterBatch := controller.JobRetrieveAll()
		metricMonitoring.WithLabelValues("FetchJobs").Observe(timer.Mark().Seconds())

		timer.Mark()
		var lockedMessages []controller.JobMessage
		var vmJobsToRestart []orc.Job
		var vmSuspendUpdates []orc.ResourceUpdateAndId[orc.JobUpdate]
		for _, job := range activeJobsAfterBatch {
			if job.Status.State == orc.JobStateInQueue || job.Status.State == orc.JobStateRunning {
				if reason := IsJobLocked(job); reason.Present {
					skipCleanupForLiveFolderMount := false
					isComputeCreditLock := reason.Value.Err != nil && reason.Value.Err.ErrorCode == "NOT_ENOUGH_COMPUTE_CREDITS"
					if !isComputeCreditLock && job.Specification.Product.Category == shared.IntegratedTerminalAppName {
						pod, podExists := shared.JobPods.Retrieve(fmt.Sprintf("j-%s-job-0", job.Id))
						if podExists && pod.DeletionTimestamp == nil && pod.Annotations[containers.FolderMounterAnnotationMountId] != "" {
							skipCleanupForLiveFolderMount = containers.FolderMounterIsAvailableOnNode(pod.Spec.NodeName)
						}
					} else if !isComputeCreditLock && backendIsContainers(job) && len(containers.FolderMounterDynamicResources(job)) > 0 {
						staticOnlyJob := containers.FolderMounterStripDynamicResources(job)
						staticLocked := IsJobLockedEx(&staticOnlyJob, map[string]string{})
						if !staticLocked.Present {
							skipCleanupForLiveFolderMount = containers.FolderMounterJobCanHotUnmount(job)
						}
					}
					if !skipCleanupForLiveFolderMount {
						lockedMessages = append(lockedMessages, controller.JobMessage{
							JobId:   job.Id,
							Message: reason.Value.Reason,
						})

						if backendIsKubevirt(job) {
							_, _ = vmDetachLockedResources(job)

							shared.RemoveFromQueue(job.Id)
							vmJobsToRestart = append(vmJobsToRestart, *job)
							vmSuspendUpdates = append(vmSuspendUpdates, orc.ResourceUpdateAndId[orc.JobUpdate]{
								Id: job.Id,
								Update: orc.JobUpdate{
									State:  util.OptValue(orc.JobStateSuspended),
									Status: util.OptValue(reason.Value.Reason),
								},
							})
						} else {
							tracker.RequestCleanup(job.Id)
						}
					}
				}

				if now.After(nextMountReport) {
					mounts, ok := shared.ResolveJobMounts(job)
					if ok {
						for _, mount := range mounts {
							filesystem.ActivityRecord(
								rpc.Actor{
									Username: job.Owner.CreatedBy,
								},
								filesystem.ActivityEvent{
									Kind:      filesystem.ActivityMount,
									Operation: filesystem.ActivityOperationMount,
									Targets:   []filesystem.ActivityTarget{{UCloudPath: mount.UCloudPath}},
								},
							)
						}
					}
				}
			}
		}

		if now.After(nextMountReport) {
			nextMountReport = now.Add(30 * time.Minute)
		}

		metricMonitoring.WithLabelValues("CheckingLockState").Observe(timer.Mark().Seconds())

		timer.Mark()
		_ = controller.JobTrackMessage(lockedMessages)
		if len(vmSuspendUpdates) > 0 {
			_ = controller.JobTrackRawUpdates(vmSuspendUpdates)
		}
		metricMonitoring.WithLabelValues("JobUpdates").Observe(timer.Mark().Seconds())

		for _, job := range vmJobsToRestart {
			_ = suspend(job)
			_ = unsuspend(job)
		}
	}

	go func() {
		for _, jobId := range tracker.terminationRequested {
			job, ok := controller.JobRetrieve(jobId)
			if ok {
				_ = terminate(controller.JobTerminateRequest{Job: job, IsCleanup: true})
			}
		}

		for _, jobId := range tracker.cleanupWithoutDelete {
			job, ok := controller.JobRetrieve(jobId)
			if ok {
				_ = terminate(controller.JobTerminateRequest{
					Job:                  job,
					IsCleanup:            true,
					SkipResourceDeletion: true,
				})
			}
		}

		for _, jobId := range batchResults.TerminatedDueToUnknownState {
			job, ok := controller.JobRetrieve(jobId)
			if ok {
				if backendIsKubevirt(job) {
					log.Warn("Refusing unknown-state cleanup for virtual machine job %s", jobId)
					continue
				}
				_ = terminate(controller.JobTerminateRequest{Job: job, IsCleanup: true})
			}
		}

		var kubevirtStarted []orc.Job
		var containersStarted []orc.Job
		for _, jobId := range batchResults.NormalStart {
			job, ok := controller.JobRetrieve(jobId)
			if ok {
				if backendIsKubevirt(job) {
					kubevirtStarted = append(kubevirtStarted, *job)
				} else if backendIsContainers(job) {
					containersStarted = append(containersStarted, *job)
				}
			}
		}

		if len(containersStarted) > 0 {
			containers.OnStart(containersStarted)
		}
		if len(kubevirtStarted) > 0 {
			kubevirt.OnStart(kubevirtStarted)
		}

		for _, job := range containersStarted {
			controller.IngressAutoRegister(&job)
		}
		for _, job := range kubevirtStarted {
			controller.IngressAutoRegister(&job)
		}
	}()

	// Accounting
	// -----------------------------------------------------------------------------------------------------------------
	if now.After(nextAccounting) {
		timer.Mark()
		var reports []apm.ReportUsageRequest

		for _, job := range activeJobs {
			timeReport := shared.ComputeRunningTime(job)
			accUnits := convertJobTimeToAccountingUnits(job, timeReport.TimeConsumed)
			reports = append(reports, apm.ReportUsageRequest{
				IsDeltaCharge: false,
				Owner:         apm.WalletOwnerFromIds(job.Owner.CreatedBy, job.Owner.Project.Value),
				CategoryIdV2: apm.ProductCategoryIdV2{
					Name:     job.Specification.Product.Category,
					Provider: job.Specification.Product.Provider,
				},
				Usage: accUnits,
				Description: apm.ChargeDescription{
					Scope: util.OptValue(fmt.Sprintf("job-%v", job.Id)),
				},
			})
		}

		if len(reports) > 0 {
			reportsChunked := util.ChunkBy(reports, 500)

			for chunkIdx := 0; chunkIdx < len(reportsChunked); chunkIdx++ {
				// NOTE(Dan): Results are completely ignored here, and we rely solely on the APM events which will
				// trigger when the wallet is locked.

				reportChunk := reportsChunked[chunkIdx]

				_, err := apm.ReportUsage.Invoke(fnd.BulkRequest[apm.ReportUsageRequest]{Items: reportChunk})
				if err != nil {
					log.Info("Failed to report usage: %s", err)
				}
			}
		}

		nextAccounting = now.Add(time.Duration(shared.ServiceConfig.Compute.AccountingIntervalSeconds) * time.Second)
		metricMonitoring.WithLabelValues("JobAccounting").Observe(timer.Mark().Seconds())
	}

	// Public link self-healing
	// -----------------------------------------------------------------------------------------------------------------
	if now.After(nextPublicLinkReconcile) {
		timer.Mark()
		for _, job := range activeJobs {
			if job.Status.State == orc.JobStateRunning {
				controller.IngressAutoRegister(job)
			}
		}
		nextPublicLinkReconcile = now.Add(30 * time.Second)
		metricMonitoring.WithLabelValues("PublicLinkReconcile").Observe(timer.Mark().Seconds())
	}

	// Node remaining capacity calculation
	// -----------------------------------------------------------------------------------------------------------------
	// The following snippet of code will calculate exactly how many resources are left on the node based directly
	// on the information available to us in Kubernetes. This solution is supposed to be as robust as possible and is
	// intended to avoid any kind of OutOfCpu error that K8s might return to us if we schedule a pod slightly before
	// K8s is ready for it. The scheduler, technically, works without it, but K8s might complain a lot.
	//
	// Unfortunately, K8s doesn't just expose a set of numbers we can read. Instead, we must compute this from a list of
	// pods. In most deployment scenarios, the K8s client doesn't have cluster-wide read rights. As a result, we compute
	// everything we can from the app namespace and guess what the remaining reservation is. These are configurable in
	// the service configuration files.
	//
	// NOTE(Dan): This step must occur _after_ replicas being pruned.
	//
	// TODO(Dan): I am slightly worried that for VMs this really just serves as a minimum usage and not something that
	//  represents the expected usage in the near future. For VMs, this might be very wrong if they haven't created
	//   their pod immediately after the schedule.

	timer.Mark()
	{
		groupsByNode := map[string]map[string]util.Empty{}
		addAntiAffinityGroup := func(job *orc.Job, nodeName string) {
			if job == nil || nodeName == "" {
				return
			}
			group := shared.JobAntiAffinityGroup(job)
			if !group.Present {
				return
			}
			groups := groupsByNode[nodeName]
			if groups == nil {
				groups = map[string]util.Empty{}
				groupsByNode[nodeName] = groups
			}
			groups[group.Value] = util.Empty{}
		}
		for jobId, nodeName := range vmNodeAssignments {
			addAntiAffinityGroup(kubevirtJobs[jobId], nodeName)
		}
		for _, pod := range schedulingPods {
			addAntiAffinityGroup(activeJobs[pod.Labels["ucloud.dk/jobId"]], pod.Spec.NodeName)
		}
		advertisedCpuByNode := map[string]int{}
		for _, sched := range schedulers {
			for _, replica := range sched.Replicas {
				addAntiAffinityGroup(activeJobs[replica.JobId], replica.Node)
				advertisedCpuByNode[replica.Node] += replica.AdvertisedCpuMillis
				key := schedulerReplicaKey{
					JobId: replica.JobId,
					Rank:  replica.Rank,
					Node:  replica.Node,
				}
				if _, observed := observedReplicas[key]; !observed {
					usage := podUsageByNode[replica.Node]
					usage.Add(replica.SchedulerDimensions)
					podUsageByNode[replica.Node] = usage
				}
			}
		}
		for _, sched := range schedulers {
			for nodeName, node := range sched.Nodes {
				sched.SynchronizeNodeAntiAffinity(nodeName, groupsByNode[nodeName])
				sched.SynchronizeNodeUsage(nodeName, podUsageByNode[nodeName])
				node.AdvertisedCpuRemainingMillis = node.Capacity.CpuMillis - advertisedCpuByNode[nodeName]
			}
		}
	}
	metricMonitoring.WithLabelValues("NodeCapacity").Observe(timer.Mark().Seconds())

	// NOTE(Dan): This code obviously implies that the service is always running somewhere which only sysadmins can
	// reach it. This is the case for us. I believe it should be in the future. TODO?
	// TODO Potentially remove this for performance
	requestDump := false
	if _, err := os.Stat("/tmp/scheduler-dump-requested"); err == nil {
		_ = os.Remove("/tmp/scheduler-dump-requested")
		requestDump = true
	}

	// Job scheduling
	// -----------------------------------------------------------------------------------------------------------------
	timer.Mark()
	entriesToSubmit := shared.SwapScheduleQueue()
	for _, entry := range entriesToSubmit {
		if shared.ScheduleCancelled(entry.Id) {
			shared.ClearScheduleCancellation(entry.Id)
			continue
		}

		sched, ok := getSchedulerByJob(entry)
		if ok {
			if len(sched.JobReplicaEntries(entry.Id)) > 0 {
				shared.RequestSchedule(entry)
				continue
			}

			sched.RegisterJobInQueue(entry.Id, shared.JobDimensions(entry),
				entry.Specification.Replicas, shared.JobAntiAffinityGroup(entry), entry, entry.CreatedAt,
				timeAllocationOrDefault(entry.Specification.TimeAllocation))

			if !sched.JobInQueue(entry.Id) {
				shared.RequestSchedule(entry)
			}
		}
	}
	metricMonitoring.WithLabelValues("RegisterInQueue").Observe(timer.Mark().Seconds())

	var scheduleMessages []controller.JobMessage
	var allScheduled []*SchedulerReplicaEntry

	for _, sched := range schedulers {
		if requestDump {
			sched.DumpStateToFile.Set(fmt.Sprintf("/tmp/scheduler-%s.json", strings.ReplaceAll(sched.Name, "/", "_")))
		}

		timer.Mark()
		jobsToSchedule := sched.Schedule()
		for _, replica := range jobsToSchedule {
			for _, other := range schedulers {
				if other == sched {
					continue
				}
				if node, ok := other.Nodes[replica.Node]; ok {
					node.Remaining.Subtract(replica.SchedulerDimensions)
					node.AdvertisedCpuRemainingMillis -= replica.AdvertisedCpuMillis
				}
			}
		}
		metricMonitoring.WithLabelValues("Placement").Observe(timer.Mark().Seconds())

		length := len(jobsToSchedule)
		for i := 0; i < length; i++ {
			timer.Mark()
			toSchedule := &jobsToSchedule[i]
			job, ok := controller.JobRetrieve(toSchedule.JobId)
			if !ok {
				continue
			}
			job = jobWithTransientApiServers(job, toSchedule.Data)
			allScheduled = append(allScheduled, toSchedule)

			var localMessages []controller.JobMessage = nil
			sendMessages := true
			placementSubmitted := false
			_, isIApp := controller.IntegratedApplications[job.Specification.Product.Category]

			if job.Specification.Replicas == 1 {
				localMessages = append(localMessages, controller.JobMessage{
					JobId:   job.Id,
					Message: fmt.Sprintf("Job has been scheduled and is starting soon (Assigned to %s)", toSchedule.Node),
				})
			} else {
				if toSchedule.Rank == 0 {
					localMessages = append(localMessages, controller.JobMessage{
						JobId:   job.Id,
						Message: fmt.Sprintf("Job has been scheduled and is starting soon (Rank 0 assigned to %v)", toSchedule.Node),
					})
				}
			}
			metricMonitoring.WithLabelValues("Sync").Observe(timer.Mark().Seconds())

			toolBackend := job.Status.ResolvedApplication.Value.Invocation.Tool.Tool.Value.Description.Backend
			if toolBackend == orc.ToolBackendVirtualMachine {
				timer.Mark()
				err := kubevirt.StartScheduledJob(job, toSchedule.Rank, toSchedule.Node, toSchedule.CpuMillis)
				placementSubmitted = err == nil
				metricMonitoring.WithLabelValues("StartJob").Observe(timer.Mark().Seconds())
				if err != nil {
					localMessages = append(localMessages, controller.JobMessage{
						JobId:   job.Id,
						Message: fmt.Sprintf("Failed to schedule job: %s", err),
					})

					_, didNotify := didNotifyUnableToSchedule[job.Id]
					if didNotify {
						sendMessages = false
					} else {
						didNotifyUnableToSchedule[job.Id] = util.Empty{}
					}
				} else {
					delete(didNotifyUnableToSchedule, job.Id)
				}
			} else {
				timer.Mark()
				err := containers.StartScheduledJob(job, toSchedule.Rank, toSchedule.Node, toSchedule.CpuMillis)
				placementSubmitted = err == nil
				metricMonitoring.WithLabelValues("StartJob").Observe(timer.Mark().Seconds())

				if err != nil {
					localMessages = append(localMessages, controller.JobMessage{
						JobId:   job.Id,
						Message: fmt.Sprintf("Failed to schedule job: %s", err),
					})

					if isIApp {
						_, didNotify := didNotifyUnableToSchedule[job.Id]
						if didNotify {
							sendMessages = false
						} else {
							didNotifyUnableToSchedule[job.Id] = util.Empty{}
						}
					}

					if !isIApp {
						// IApps typically hits this branch if they are out of resources. We do not want them to stop
						// attempting to re-schedule in this scenario. Generally we do not want iapps to enter a
						// final state ever.
						timer.Mark()
						_ = terminate(controller.JobTerminateRequest{
							Job:       job,
							IsCleanup: false,
						})
						metricMonitoring.WithLabelValues("TerminateJobs").Observe(timer.Mark().Seconds())
					}
				} else {
					if isIApp {
						delete(didNotifyUnableToSchedule, job.Id)
					}
				}
			}

			if placementSubmitted {
				for replicaIdx := range sched.Replicas {
					replica := &sched.Replicas[replicaIdx]
					if replica.JobId == toSchedule.JobId && replica.Rank == toSchedule.Rank {
						replica.Submitted = true
					}
				}
			}
			if sendMessages {
				scheduleMessages = util.Combined(scheduleMessages, localMessages)
			}
		}
	}

	queueStatusMap := map[apm.ProductReference]util.Option[orc.JobQueueStatus]{}
	for _, product := range shared.Machines {
		_, group, _, ok := shared.ServiceConfig.Compute.ResolveMachine(product.Name, product.Category.Name)
		if !ok {
			continue
		}
		sched, ok := getScheduler(product.Category.Name, group.GroupName)
		if !ok {
			continue
		}

		var allNodes []*SchedulerNode
		for _, node := range sched.Nodes {
			allNodes = append(allNodes, node)
		}

		singleEntry := &SchedulerQueueEntry{
			JobId:               "0",
			SchedulerDimensions: shared.JobDimensionsFromProductOnly(&product),
			Replicas:            1,
		}

		doubleEntry := &SchedulerQueueEntry{
			JobId:               "0",
			SchedulerDimensions: shared.JobDimensionsFromProductOnly(&product),
			Replicas:            2,
		}

		anyAvailable := sched.trySchedule(singleEntry, allNodes, true, nil) != nil
		moreAvailable := sched.trySchedule(doubleEntry, allNodes, true, nil) != nil

		status := orc.JobQueueFull
		if anyAvailable && moreAvailable {
			status = orc.JobQueueAvailable
		} else if anyAvailable && !moreAvailable {
			status = orc.JobQueueBusy
		} else {
			status = orc.JobQueueFull
		}

		queueStatusMap[product.ToReference()] = util.OptValue(status)
	}
	schedulerStatus.Store(&queueStatusMap)

	timer.Mark()
	for newIdx := 0; newIdx < len(entriesToSubmit); newIdx++ {
		newJob := entriesToSubmit[newIdx]

		found := false
		for schedIdx := 0; schedIdx < len(allScheduled); schedIdx++ {
			scheduled := allScheduled[schedIdx]
			if scheduled.JobId == newJob.Id {
				found = true
				break
			}
		}

		if !found && queueStatusMap[newJob.Specification.Product].Value == orc.JobQueueFull {
			scheduleMessages = append(scheduleMessages, controller.JobMessage{
				JobId: newJob.Id,
				Message: "There are currently no machines available to run your job.\n" +
					"A smaller machine might give you quicker access to your job.",
			})
		}
	}

	_ = controller.JobTrackMessage(scheduleMessages)
	metricMonitoring.WithLabelValues("JobUpdates").Observe(timer.Mark().Seconds())
}

type NodeCatGroup struct {
	Category string
	Group    string
}

func bestEffortNodeGroup(categoryName string, category cfg.K8sMachineCategory) string {
	if _, ok := category.Groups[categoryName]; ok {
		return categoryName
	}

	keys := make([]string, 0, len(category.Groups))
	for key := range category.Groups {
		keys = append(keys, key)
	}
	slices.Sort(keys)

	for _, key := range keys {
		group := category.Groups[key]
		if group.Fraction.Numerator == 1 && group.Fraction.Denominator == 1 {
			return key
		}
	}

	if len(keys) > 0 {
		return keys[0]
	}

	return categoryName
}

func nodeCategories(node *k8score.Node) []NodeCatGroup {
	// NOTE(Dan): It is really important that production providers only return 1. Being able to return more than one
	// is just for testing in resource-constrained environments.
	parseResult := func(machineLabel string) []NodeCatGroup {
		if len(machineLabel) == 0 {
			return nil
		} else {
			var nodes []string
			if machineLabel[0] == '[' {
				_ = json.Unmarshal([]byte(machineLabel), &nodes)
			} else {
				nodes = []string{machineLabel}
			}

			var result []NodeCatGroup
			for _, n := range nodes {
				toks := strings.Split(n, "/")
				if len(toks) == 2 {
					result = append(result, NodeCatGroup{
						Category: toks[0],
						Group:    toks[1],
					})
				} else {
					result = append(result, NodeCatGroup{
						Category: n,
						Group:    n,
					})
				}
			}

			return result
		}
	}

	var result []NodeCatGroup
	result = append(result, parseResult(node.Labels["ucloud.dk/machine"])...)
	result = append(result, parseResult(node.Annotations["ucloud.dk/machine"])...)
	return result
}

func convertJobTimeToAccountingUnits(job *orc.Job, timeConsumed time.Duration) int64 {
	k8sCategory := shared.ServiceConfig.Compute.Machines[job.Specification.Product.Category]

	productUnits := float64(job.Specification.Replicas)
	switch k8sCategory.Payment.Unit {
	case cfg.MachineResourceTypeCpu:
		productUnits *= float64(job.Status.ResolvedProduct.Value.Cpu)
	case cfg.MachineResourceTypeGpu:
		productUnits *= float64(job.Status.ResolvedProduct.Value.Gpu)
	case cfg.MachineResourceTypeMemory:
		productUnits *= float64(job.Status.ResolvedProduct.Value.MemoryInGigs)
	case "":
		// Use just the nodes. This is used when type is currency.
	}

	productFraction := job.Status.ResolvedProduct.Value.Fraction
	if productFraction.Denominator > 0 && productFraction.Numerator > 0 {
		productUnits *= float64(productFraction.Numerator) / float64(productFraction.Denominator)
	}

	baseTimeUnit := 1 * time.Minute
	switch k8sCategory.Payment.Interval {
	case cfg.PaymentIntervalSecondly:
		baseTimeUnit = time.Second
	case cfg.PaymentIntervalMinutely:
		baseTimeUnit = time.Minute
	case cfg.PaymentIntervalHourly:
		baseTimeUnit = time.Hour
	case cfg.PaymentIntervalDaily:
		baseTimeUnit = 24 * time.Hour
	}

	timeUnits := float64(timeConsumed) / float64(baseTimeUnit)

	hasPrice := k8sCategory.Payment.Type == cfg.PaymentTypeMoney
	price := float64(1)
	if hasPrice {
		price = float64(job.Status.ResolvedProduct.Value.Price) / 1000000
	}

	accountingUnitsUsed := productUnits * timeUnits * price
	if hasPrice {
		accountingUnitsUsed *= 1000000
	}

	return int64(accountingUnitsUsed)
}

var (
	metricMonitoring = promauto.NewSummaryVec(
		prometheus.SummaryOpts{
			Namespace: "ucloud_im",
			Subsystem: "jobs",
			Name:      "monitoring_seconds",
			Help:      "Summary of the duration (in seconds) it takes to monitor a specific section",
			Objectives: map[float64]float64{
				0.5:  0.01,
				0.75: 0.01,
				0.95: 0.01,
				0.99: 0.01,
			},
		},
		[]string{"section"},
	)
)
