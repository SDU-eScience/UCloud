package filesystem

import (
	"bytes"
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"

	"golang.org/x/sys/unix"
	"ucloud.dk/shared/pkg/util"
)

func ReadFile(path string, maxBytes int64) ([]byte, *util.HttpError) {
	file, ok := OpenFile(path, unix.O_RDONLY|unix.O_NONBLOCK, 0)
	if !ok {
		return nil, util.UserHttpError("Could not find file")
	}
	defer util.SilentClose(file)

	info, err := file.Stat()
	if err != nil || info.IsDir() {
		return nil, util.UserHttpError("Could not read file")
	}
	if !info.Mode().IsRegular() {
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
	dir, ok := OpenFile(path, unix.O_RDONLY|unix.O_NONBLOCK, 0)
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
	file, ok := OpenFile(path, unix.O_RDONLY|unix.O_NONBLOCK, 0)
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
	return WriteFileAtomicFromReader(path, bytes.NewReader(data), 0, perm)
}

func WriteFileAtomicFromReader(path string, src io.Reader, maxBytes int64, perm uint32) *util.HttpError {
	if err := DoCreateFolder(filepath.Dir(path)); err != nil {
		return err
	}

	parent, ok := OpenFile(filepath.Dir(path), unix.O_RDONLY|unix.O_DIRECTORY, 0)
	if !ok {
		return util.UserHttpError("Could not write file")
	}
	defer util.SilentClose(parent)

	base := filepath.Base(path)
	if base == "" || base == "." || base == ".." {
		return util.UserHttpError("Could not write file")
	}
	var existing unix.Stat_t
	statErr := unix.Fstatat(int(parent.Fd()), base, &existing, unix.AT_SYMLINK_NOFOLLOW)
	created := errors.Is(statErr, unix.ENOENT)

	tmpName := fmt.Sprintf(".%s.tmp-%s", base, util.RandomToken(16))
	tmpFd, err := unix.Openat(int(parent.Fd()), tmpName, unix.O_WRONLY|unix.O_CREAT|unix.O_EXCL|unix.O_NOFOLLOW|unix.O_CLOEXEC, perm)
	if err != nil {
		return util.UserHttpError("Could not create temporary file")
	}
	_ = unix.Fchown(tmpFd, DefaultUid, DefaultUid)
	tmpFile := os.NewFile(uintptr(tmpFd), tmpName)
	cleanupTemporary := func() {
		_ = unix.Unlinkat(int(parent.Fd()), tmpName, 0)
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
		cleanupTemporary()
		return util.UserHttpError("File is too large")
	}
	if writeErr != nil || closeErr != nil {
		cleanupTemporary()
		return util.UserHttpError("Could not write file")
	}

	if err := unix.Renameat(int(parent.Fd()), tmpName, int(parent.Fd()), base); err != nil {
		cleanupTemporary()
		return util.UserHttpError("Could not write file")
	}
	if created {
		activityRecordCreatedPath(path)
	}
	return nil
}
