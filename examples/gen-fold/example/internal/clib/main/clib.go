package main

/*
#include <string.h>
#include <stdlib.h>
	  
typedef enum Encoding {
  RAW,
  GZIP
} Encoding;
		  

typedef struct StoreCfg {
  char* root;
  Encoding encoding;
} StoreCfg;
	
*/
import "C"
import "fmt"
import "unsafe"
import "sync"
import api "github.com/example/blobstore/example/api"
import clib "github.com/example/blobstore/example/internal/clib"

func main() {}

//=== INIT ===

var stores api.Stores
	

var handles_mu sync.RWMutex

var store_handles []api.Store

func getStoreHandle(handle int64) api.Store {
	handles_mu.RLock()
	defer handles_mu.RUnlock()
	return store_handles[handle]
}

func addStoreHandle(value api.Store) int64 {
	handles_mu.Lock()
	defer handles_mu.Unlock()
	store_handles = append(store_handles, value)
	return int64(len(store_handles) - 1)
}

func clearStoreHandle(handle int64) {
	handles_mu.Lock()
	defer handles_mu.Unlock()
	store_handles[handle] = nil
}

type cInit interface {
	Stores() api.Stores
}

//export InitLibrary
func InitLibrary() {
	var init cInit = clib.NewInit()

	stores = init.Stores()
}




//=== Stores ===

//export Stores_Open
	func Stores_Open(cfg C.StoreCfg) int64 {
		return addStoreHandle(stores.Open(GoStoreCfg(&cfg)))
	}

//export Stores_Close
	func Stores_Close(handle int64)  {
		stores.Close(getStoreHandle(handle))
  clearStoreHandle(handle)
	}


//=== Store ===






//=== BlobReader ===

//export BlobReader_Path
	func BlobReader_Path(handle int64, basePath *C.char) *C.char {
		folded := getStoreHandle(handle).BlobReader(C.GoString(basePath))
return C.CString(folded.Path())
	}



//export BlobReader_SyncBlobsToFs
	func BlobReader_SyncBlobsToFs(handle int64, basePath *C.char, target *C.char, cerr **C.char) *C.char {
		folded := getStoreHandle(handle).BlobReader(C.GoString(basePath))
result, err := folded.SyncBlobsToFs(C.GoString(target))
  if err != nil { *cerr = C.CString(err.Error()) }
  return C.CString(result)
	}


//=== BlobWriter ===

//export BlobWriter_Path
	func BlobWriter_Path(handle int64, basePath *C.char) *C.char {
		folded := getStoreHandle(handle).BlobWriter(C.GoString(basePath))
return C.CString(folded.Path())
	}




//=== ReadOnlyBlob ===

//export ReadOnlyBlob_Exists
	func ReadOnlyBlob_Exists(handle int64, basePath *C.char, path *C.char) C.short {
		folded := getStoreHandle(handle).BlobReader(C.GoString(basePath)).ReadOnlyBlob(C.GoString(path))
return CBool(folded.Exists())
	}

//export ReadOnlyBlob_Size
	func ReadOnlyBlob_Size(handle int64, basePath *C.char, path *C.char, cok *C.short) C.longlong {
		folded := getStoreHandle(handle).BlobReader(C.GoString(basePath)).ReadOnlyBlob(C.GoString(path))
result, ok := folded.Size()
  if ok { *cok = 1 } else { *cok = 0 }
  return C.longlong(result)
	}

//export ReadOnlyBlob_ETag
	func ReadOnlyBlob_ETag(handle int64, basePath *C.char, path *C.char, cok *C.short) *C.char {
		folded := getStoreHandle(handle).BlobReader(C.GoString(basePath)).ReadOnlyBlob(C.GoString(path))
result, ok := folded.ETag()
  if ok { *cok = 1 } else { *cok = 0 }
  return C.CString(result)
	}

//export ReadOnlyBlob_Get
	func ReadOnlyBlob_Get(handle int64, basePath *C.char, path *C.char, clen *C.size_t, cok *C.short) *C.char {
		folded := getStoreHandle(handle).BlobReader(C.GoString(basePath)).ReadOnlyBlob(C.GoString(path))
result, ok := folded.Get()
  if ok { *cok = 1 } else { *cok = 0 }
  *clen = C.size_t(len(result))
  return (*C.char)(C.CBytes(result))
	}


//=== WritableBlob ===

//export WritableBlob_Put
	func WritableBlob_Put(handle int64, basePath *C.char, path *C.char, content *C.char, content_length C.size_t, cerr **C.char)  {
		folded := getStoreHandle(handle).BlobWriter(C.GoString(basePath)).WritableBlob(C.GoString(path))
err := folded.Put(C.GoBytes(unsafe.Pointer(content), C.int(content_length)))
  if err != nil { *cerr = C.CString(err.Error()) }
	}

//export WritableBlob_Exists
	func WritableBlob_Exists(handle int64, basePath *C.char, path *C.char) C.short {
		folded := getStoreHandle(handle).BlobWriter(C.GoString(basePath)).WritableBlob(C.GoString(path))
return CBool(folded.Exists())
	}

//export WritableBlob_Size
	func WritableBlob_Size(handle int64, basePath *C.char, path *C.char, cok *C.short) C.longlong {
		folded := getStoreHandle(handle).BlobWriter(C.GoString(basePath)).WritableBlob(C.GoString(path))
result, ok := folded.Size()
  if ok { *cok = 1 } else { *cok = 0 }
  return C.longlong(result)
	}

//export WritableBlob_ETag
	func WritableBlob_ETag(handle int64, basePath *C.char, path *C.char, cok *C.short) *C.char {
		folded := getStoreHandle(handle).BlobWriter(C.GoString(basePath)).WritableBlob(C.GoString(path))
result, ok := folded.ETag()
  if ok { *cok = 1 } else { *cok = 0 }
  return C.CString(result)
	}

//export WritableBlob_Get
	func WritableBlob_Get(handle int64, basePath *C.char, path *C.char, clen *C.size_t, cok *C.short) *C.char {
		folded := getStoreHandle(handle).BlobWriter(C.GoString(basePath)).WritableBlob(C.GoString(path))
result, ok := folded.Get()
  if ok { *cok = 1 } else { *cok = 0 }
  *clen = C.size_t(len(result))
  return (*C.char)(C.CBytes(result))
	}


//=== ENUMS ===


func GoEncoding(fromC *C.Encoding) api.Encoding {
  if *fromC == 0 { return "RAW" }
  if *fromC == 1 { return "GZIP" }

  panic(fmt.Sprintf("Unknown ordinal for Encoding: %d", *fromC))
}

func CEncoding(fromGo api.Encoding) C.Encoding {
  if fromGo == "RAW" { return 0 }
  if fromGo == "GZIP" { return 1 }

  panic(fmt.Sprintf("Unknown value for Encoding: %s", fromGo))
}
	

//=== STRUCTS ===


func GoStoreCfg(fromC *C.StoreCfg) api.StoreCfg {
	return api.StoreCfg{
		Root: C.GoString(fromC.root),
  Encoding: GoEncoding(&fromC.encoding),
	}
}

func CStoreCfg(fromGo api.StoreCfg) C.StoreCfg {
	return C.StoreCfg{
		root: C.CString(fromGo.Root),
  encoding: CEncoding(fromGo.Encoding),
	}
}
	

//=== FREE ===


//export FreeString
func FreeString(str *C.char) {
	C.free(unsafe.Pointer(str))
}

//export FreeBytes
func FreeBytes(bytes *C.char) {
	C.free(unsafe.Pointer(bytes))
}

// FreeArray releases the backing storage of a *returned* array — the single C.malloc
// CMapSlice made for it. The elements are not touched: an element that owns memory has to
// be released first, one at a time, because only the caller knows how many there are.
//
// It is C.free like the two above, and takes *C.char only because every pointer converts
// to one; the array may just as well be a **C.char or a *C.Source. Named separately all
// the same, since a returned array has no Free<Struct> of its own to hang this off and a
// caller reaching for FreeString on a **C.char has to stop and wonder whether that is
// right.
//export FreeArray
func FreeArray(array *C.char) {
	C.free(unsafe.Pointer(array))
}



//export FreeStoreCfg
func FreeStoreCfg(fromC *C.StoreCfg) {
  C.free(unsafe.Pointer(fromC.root))
}
	

//=== UTIL ===


func CBool(flag bool) C.short {
	if flag {
		return C.short(1)
	}
	return C.short(0)
}

func GoMapSlice[T, U any](source *T, length int, f func(*T) U) []U {
	target := make([]U, 0, length)
	for _, t := range unsafe.Slice(source, length) {
		target = append(target, f(&t))
	}
	return target
}

// The result is C-allocated and owned by the caller, who must release it with
// the generated Free* functions.
func CMapSlice[T, U any](source []T, f func(T) U) *U {
	if len(source) == 0 {
		return nil
	}
	var zero U
	target := (*U)(C.malloc(C.size_t(len(source)) * C.size_t(unsafe.Sizeof(zero))))
	slice := unsafe.Slice(target, len(source))
	for i, t := range source {
		slice[i] = f(t)
	}
	return target
}

// Per-element converters for arrays of basic types. GoMapSlice and CMapSlice are handed
// one converter per element, and only custom types have one generated for them
// (GoSource / CSource); these serve the basic elements. Each C-allocated string in a
// returned array is owned by the caller, exactly as a bare string return is.
func GoElemString(fromC **C.char) string { return C.GoString(*fromC) }

func CElemString(fromGo string) *C.char { return C.CString(fromGo) }

func GoElemFloat64(fromC *C.double) float64 { return float64(*fromC) }

func CElemFloat64(fromGo float64) C.double { return C.double(fromGo) }

func GoElemInt64(fromC *C.longlong) int64 { return int64(*fromC) }

func CElemInt64(fromGo int64) C.longlong { return C.longlong(fromGo) }

func GoElemInt32(fromC *C.int) int32 { return int32(*fromC) }

func CElemInt32(fromGo int32) C.int { return C.int(fromGo) }

func GoElemBool(fromC *C.short) bool { return *fromC == 1 }

func CElemBool(fromGo bool) C.short { return CBool(fromGo) }

    