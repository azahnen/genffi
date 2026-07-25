package api  


type Encoding string
	
const (
	EncodingRAW Encoding = "RAW"
  EncodingGZIP Encoding = "GZIP"
)
		


type StoreCfg struct {
  Root string
  Encoding Encoding
}
  


type Stores interface {
  Open(cfg StoreCfg) Store
  Close(store Store) 
}


type Store interface {
  BlobReader(basePath string) BlobReader
  BlobWriter(basePath string) BlobWriter
}


type BlobReader interface {
  Path() string
  ReadOnlyBlob(path string) ReadOnlyBlob
  SyncBlobsToFs(target string) (string, error)
}


type BlobWriter interface {
  Path() string
  WritableBlob(path string) WritableBlob
}


type ReadOnlyBlob interface {
  Exists() bool
  Size() (int64, bool)
  ETag() (string, bool)
  Get() ([]byte, bool)
}


type WritableBlob interface {
  Put(content []byte) error
  Exists() bool
  Size() (int64, bool)
  ETag() (string, bool)
  Get() ([]byte, bool)
}

      