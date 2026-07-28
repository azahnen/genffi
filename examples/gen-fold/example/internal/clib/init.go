// Scaffolded by genffi. Yours to edit.
//
// The factory `InitLibrary` calls, in the package next to the wrapper. genffi
// writes the shape — one getter per `@singleton`, which is what the generated
// `cInit` in `main/clib.go` requires — and stops there, because which
// implementation each one returns is yours to say.
//
// Written only when it is absent, so it is safe to edit: every later run finds
// it and leaves it alone. Delete it to get this scaffold back.
//
// The fingerprint below is how a later run tells that the definitions have moved
// on from what is here — it says so and still leaves the file alone. Keep the
// line to keep being told; remove it and nothing is reported.
//
// genffi:scaffold 1fd0f270c6c3

package clib

import (
	api "github.com/example/blobstore/example/api"
	impl "github.com/example/blobstore/example/impl"
)

type initStub struct{}

func (initStub) Stores() api.Stores { return impl.NewStores() }

func NewInit() initStub { return initStub{} }
