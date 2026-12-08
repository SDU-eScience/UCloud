package filesystem

import (
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"

	"golang.org/x/sys/unix"
	"ucloud.dk/shared/pkg/util"
)

func ReadFile(path string, maxBytes int64) ([]byte, *util.HttpError) {
	file, ok := OpenFile(path, unix.O_RDONLY, 0)
	if !ok {
		return nil, util.UserHttpError("Could not find file")
	}
	defer util.SilentClose(file)

	info, err := file.Stat()
	if err != nil || info.IsDir() {
		return nil, util.UserHttpError("Could not read file")
	}
	if maxBytes > 0 && info.Size() > maxBytes {
		return nil, util.UserHttpError("File is too large")
	}

	data, err := io.ReadAll(file)
	if err != nil {
		return nil, util.UserHttpError("Could not read file")
	}
	return data, nil
}

func ListDirNames(path string) ([]string, *util.HttpError) {
	dir, ok := OpenFile(path, unix.O_RDONLY, 0)
	if !ok {
		return nil, util.UserHttpError("Could not find directory")
	}
	defer util.SilentClose(dir)

	info, err := dir.Stat()
	if err != nil || !info.IsDir() {
		return nil, util.UserHttpError("Could not read directory")
	}

	names, err := dir.Readdirnames(-1)
	if err != nil {
		return nil, util.UserHttpError("Could not read directory")
	}
	return names, nil
}

func Stat(path string) (os.FileInfo, *util.HttpError) {
	file, ok := OpenFile(path, unix.O_RDONLY, 0)
	if !ok {
		return nil, util.UserHttpError("Could not find file")
	}
	defer util.SilentClose(file)

	info, err := file.Stat()
	if err != nil {
		return nil, util.UserHttpError("Could not stat file")
	}
	return info, nil
}

func metadataOpenSensitivityFile(path string) (*os.File, bool) {
	components := util.Components(path)
	fd, err := unix.Open("/", unix.O_RDONLY|unix.O_DIRECTORY|unix.O_NOFOLLOW|unix.O_CLOEXEC, 0)
	if err != nil {
		return nil, false
	}
	for i, component := range components {
		flags := unix.O_RDONLY | unix.O_NOFOLLOW | unix.O_CLOEXEC
		if i == len(components)-1 {
			flags |= unix.O_NONBLOCK
		} else {
			flags |= unix.O_DIRECTORY
		}
		nextFd, openErr := unix.Openat(fd, component, flags, 0)
		_ = unix.Close(fd)
		if openErr != nil {
			return nil, false
		}
		fd = nextFd
	}
	file := os.NewFile(uintptr(fd), path)
	info, err := file.Stat()
	if err != nil || (!info.Mode().IsRegular() && !info.IsDir()) {
		_ = file.Close()
		return nil, false
	}
	return file, true
}

func WriteFileAtomic(path string, data []byte, perm uint32) *util.HttpError {
	if err := DoCreateFolder(filepath.Dir(path)); err != nil {
		return err
	}

	_, statErr := os.Stat(path)
	created := errors.Is(statErr, os.ErrNotExist)

	tmpPath := filepath.Join(filepath.Dir(path), fmt.Sprintf(".%s.tmp-%s", filepath.Base(path), util.RandomToken(16)))
	tmpFile, ok := OpenFile(tmpPath, unix.O_WRONLY|unix.O_CREAT|unix.O_EXCL, perm)
	if !ok {
		return util.UserHttpError("Could not create temporary file")
	}

	writeErr := error(nil)
	if written, err := tmpFile.Write(data); err != nil {
		writeErr = err
	} else if written != len(data) {
		writeErr = io.ErrShortWrite
	}
	if writeErr == nil {
		writeErr = tmpFile.Sync()
	}
	closeErr := tmpFile.Close()
	if writeErr != nil || closeErr != nil {
		deleteTemporaryFile(tmpPath)
		return util.UserHttpError("Could not write file")
	}

	parent, ok := OpenFile(filepath.Dir(path), unix.O_RDONLY, 0)
	if !ok {
		deleteTemporaryFile(tmpPath)
		return util.UserHttpError("Could not write file")
	}
	defer util.SilentClose(parent)

	if err := unix.Renameat(int(parent.Fd()), filepath.Base(tmpPath), int(parent.Fd()), filepath.Base(path)); err != nil {
		deleteTemporaryFile(tmpPath)
		return util.UserHttpError("Could not write file")
	}
	if created {
		activityRecordCreatedPath(path)
	}
	return nil
}

func WriteFileAtomicFromReader(path string, src io.Reader, maxBytes int64, perm uint32) *util.HttpError {
	if err := DoCreateFolder(filepath.Dir(path)); err != nil {
		return err
	}

	_, statErr := os.Stat(path)
	created := errors.Is(statErr, os.ErrNotExist)

	tmpPath := filepath.Join(filepath.Dir(path), fmt.Sprintf(".%s.tmp-%s", filepath.Base(path), util.RandomToken(16)))
	tmpFile, ok := OpenFile(tmpPath, unix.O_WRONLY|unix.O_CREAT|unix.O_EXCL, perm)
	if !ok {
		return util.UserHttpError("Could not create temporary file")
	}

	reader := src
	if maxBytes > 0 {
		reader = io.LimitReader(src, maxBytes+1)
	}
	written, writeErr := io.Copy(tmpFile, reader)
	tooLarge := maxBytes > 0 && written > maxBytes
	if writeErr == nil && !tooLarge {
		writeErr = tmpFile.Sync()
	}
	closeErr := tmpFile.Close()
	if tooLarge {
		deleteTemporaryFile(tmpPath)
		return util.UserHttpError("File is too large")
	}
	if writeErr != nil || closeErr != nil {
		deleteTemporaryFile(tmpPath)
		return util.UserHttpError("Could not write file")
	}

	parent, ok := OpenFile(filepath.Dir(path), unix.O_RDONLY, 0)
	if !ok {
		deleteTemporaryFile(tmpPath)
		return util.UserHttpError("Could not write file")
	}
	defer util.SilentClose(parent)

	if err := unix.Renameat(int(parent.Fd()), filepath.Base(tmpPath), int(parent.Fd()), filepath.Base(path)); err != nil {
		deleteTemporaryFile(tmpPath)
		return util.UserHttpError("Could not write file")
	}
	if created {
		activityRecordCreatedPath(path)
	}
	return nil
}

func deleteTemporaryFile(path string) {
	parent, ok := OpenFile(filepath.Dir(path), unix.O_RDONLY, 0)
	if !ok {
		return
	}
	defer util.SilentClose(parent)
	_ = unix.Unlinkat(int(parent.Fd()), filepath.Base(path), 0)
}
