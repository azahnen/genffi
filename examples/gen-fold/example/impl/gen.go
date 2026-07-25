package impl
		
import api "github.com/example/blobstore/example/api"


	//=== Stores ===

type Stores struct {
}

func NewStores() *Stores {
	return &Stores{}
}
	

func (s *Stores) Open(cfg api.StoreCfg) api.Store {
    panic("not implemented yet")
}
	


func (s *Stores) Close(store api.Store)  {
    panic("not implemented yet")
}
	
	

	//=== Store ===

type Store struct {
}

func NewStore() *Store {
	return &Store{}
}
	

func (s *Store) BlobReader(basePath string) api.BlobReader {
    panic("not implemented yet")
}
	


func (s *Store) BlobWriter(basePath string) api.BlobWriter {
    panic("not implemented yet")
}
	
	

	//=== BlobReader ===

type BlobReader struct {
}

func NewBlobReader() *BlobReader {
	return &BlobReader{}
}
	

func (s *BlobReader) Path() string {
    panic("not implemented yet")
}
	


func (s *BlobReader) ReadOnlyBlob(path string) api.ReadOnlyBlob {
    panic("not implemented yet")
}
	


func (s *BlobReader) SyncBlobsToFs(target string) (string, error) {
    panic("not implemented yet")
}
	
	

	//=== BlobWriter ===

type BlobWriter struct {
}

func NewBlobWriter() *BlobWriter {
	return &BlobWriter{}
}
	

func (s *BlobWriter) Path() string {
    panic("not implemented yet")
}
	


func (s *BlobWriter) WritableBlob(path string) api.WritableBlob {
    panic("not implemented yet")
}
	
	

	//=== ReadOnlyBlob ===

type ReadOnlyBlob struct {
}

func NewReadOnlyBlob() *ReadOnlyBlob {
	return &ReadOnlyBlob{}
}
	

func (s *ReadOnlyBlob) Exists() bool {
    panic("not implemented yet")
}
	


func (s *ReadOnlyBlob) Size() (int64, bool) {
    panic("not implemented yet")
}
	


func (s *ReadOnlyBlob) ETag() (string, bool) {
    panic("not implemented yet")
}
	


func (s *ReadOnlyBlob) Get() ([]byte, bool) {
    panic("not implemented yet")
}
	
	

	//=== WritableBlob ===

type WritableBlob struct {
}

func NewWritableBlob() *WritableBlob {
	return &WritableBlob{}
}
	

func (s *WritableBlob) Put(content []byte) error {
    panic("not implemented yet")
}
	


func (s *WritableBlob) Exists() bool {
    panic("not implemented yet")
}
	


func (s *WritableBlob) Size() (int64, bool) {
    panic("not implemented yet")
}
	


func (s *WritableBlob) ETag() (string, bool) {
    panic("not implemented yet")
}
	


func (s *WritableBlob) Get() ([]byte, bool) {
    panic("not implemented yet")
}
	
	

    