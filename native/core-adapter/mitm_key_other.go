//go:build !windows && !darwin && !ios && !linux && !android

package coreadapter

import (
	"context"
	"errors"
)

const mitmPlatformSupported = false

func protectMitmKey([]byte, *mitmKeyState) ([]byte, error)   { return nil, errors.ErrUnsupported }
func unprotectMitmKey([]byte, *mitmKeyState) ([]byte, error) { return nil, errors.ErrUnsupported }

type mitmOwnerLease struct{}

func acquireMitmOwnerLease(uint32) (*mitmOwnerLease, error) { return nil, errors.ErrUnsupported }
func (*mitmOwnerLease) close()                              {}
func (*mitmOwnerLease) watch(context.Context, func())       {}
