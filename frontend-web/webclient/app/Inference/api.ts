import {apiRetrieve, apiUpdate} from "@/Authentication/DataHook";

const baseContext = "/api/jobs/inference";

export interface OpenPlaygroundRequest {
    providerId: string | null;
}

export interface OpenPlaygroundResponse {
    connectTo: string;
    sessionToken: string;
}

export function openPlayground(request: OpenPlaygroundRequest): APICallParameters<OpenPlaygroundRequest, OpenPlaygroundResponse> {
    return apiUpdate(request, baseContext, "openPlayground");
}

export interface PlaygroundThread {
    id: string;
    title: string;
    updatedAt: number;
    runState?: string;
    workspaceJobId?: string;
}

export interface ListPlaygroundThreadsRequest {
    providerId: string | null;
    workbenchId?: string | null;
    itemsPerPage?: number;
    next?: string | null;
}

export interface ListPlaygroundThreadsResponse {
    threads: PlaygroundThread[];
    next?: string | null;
    itemsInTotal?: number;
}

export function listPlaygroundThreads(request: ListPlaygroundThreadsRequest): APICallParameters<ListPlaygroundThreadsRequest, ListPlaygroundThreadsResponse> {
    return apiRetrieve(request, baseContext, "playgroundThreads");
}

export type InferenceCapability = "TextGeneration" | "TextToImage" | "ImageToImage" | "TextToVideo" | "ImageToVideo" | "SpeechToText" | "SpeechToTextTimestamps" | "SpeechToTextSpeakerLabels" | "Vision" | "VideoVision" | "Audio";

export interface InferenceModel {
    name: string;
    title: string;
    capabilities: InferenceCapability[];
    defaultFor?: InferenceCapability[];
    reasoningEfforts: InferenceModelOption[];
    defaultReasoningEffort: string;
    pricePerMillion: {
        cachedInput: number;
        input: number;
        output: number;
    };
    pricePerMegaPixel: number;
    pricePerAudioMinute: number;
    pricePerVideoSecond?: Partial<Record<InferenceVideoTier, number>>;
    videoResolutions?: InferenceVideoResolution[];
    defaultVideoTier?: InferenceVideoTier;
    fileUrlRoot?: string;
    endpoint: {
        basePath: string;
        backendModelName: string;
    };
    availability: {
        public: boolean;
        availableTo: string[];
    };
    contextWindow?: number;
    chatSettings: {
        temperature: number;
        topP: number;
        maxCompletionTokens: number;
        systemPrompt?: string;
        disableTools: boolean;
    };
    page?: InferenceModelPageMetadata;
}

export function inferenceModelUsesTokenPricing(model: InferenceModel): boolean {
    return model.capabilities.some(capability =>
        capability === "TextGeneration" ||
        capability === "Vision" ||
        capability === "VideoVision" ||
        capability === "Audio"
    );
}

export function inferenceModelUsesMegaPixelPricing(model: InferenceModel): boolean {
    return model.capabilities.includes("TextToImage") || model.capabilities.includes("ImageToImage");
}

export function inferenceModelUsesAudioMinutePricing(model: InferenceModel): boolean {
    return model.capabilities.includes("SpeechToText");
}

export type InferenceVideoTier = "360p" | "480p" | "540p" | "720p" | "768p" | "1080p" | "2k" | "4k";

export const inferenceVideoTiers: InferenceVideoTier[] = ["360p", "480p", "540p", "720p", "768p", "1080p", "2k", "4k"];

export interface InferenceVideoResolution {
    width: number;
    height: number;
    tier: InferenceVideoTier;
}

export function inferenceModelUsesVideoPricing(model: InferenceModel): boolean {
    return model.capabilities.includes("TextToVideo") || model.capabilities.includes("ImageToVideo");
}

export interface InferenceModelOption {
    name: string;
    value: string;
}

export interface InferenceModelPageMetadata {
    shortDescription?: string;
    documentationUrl?: string;
    releaseDate?: number;
    about?: {
        description?: string;
        highlights?: string[];
        keyStats?: InferenceModelKeyStat[];
    };
    benchmarkScores?: Record<string, string>;
    datasheet?: {
        parameters?: string;
        activatedParameters?: string;
        quantization?: string;
    };
}

export interface InferenceModelKeyStat {
    label: string;
    value: string;
    description?: string;
}

export interface InferenceBenchmark {
    id: string;
    title: string;
    description?: string;
    higherIsBetter: boolean;
    modelNames: string[];
}

export interface ListModelsRequest {
    providerId: string | null;
}

export interface ListModelsResponse {
    models: InferenceModel[];
    benchmarks: InferenceBenchmark[];
    isAdmin: boolean;
    providerId: string;
    server: string;
}

export interface UpdateModelRequest {
    providerId: string | null;
    oldName: string;
    model: InferenceModel;
}

export interface UpdateBenchmarksRequest {
    providerId: string | null;
    benchmarks: InferenceBenchmark[];
}

export function listModels(request: ListModelsRequest): APICallParameters<ListModelsRequest, ListModelsResponse> {
    return apiRetrieve(request, baseContext, "models");
}

export function updateModel(request: UpdateModelRequest): APICallParameters<UpdateModelRequest, Record<string, never>> {
    return apiUpdate(request, baseContext, "model");
}

export function updateBenchmarks(request: UpdateBenchmarksRequest): APICallParameters<UpdateBenchmarksRequest, Record<string, never>> {
    return apiUpdate(request, baseContext, "benchmarks");
}
