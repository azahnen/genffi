/**
 * The Go side of `node-model.fixtures.ts`. Nothing is an identity, so a value that never
 * reached Go and came back unchanged still fails; and `BigText` reports the `bigint` as Go
 * decoded it, so precision lost on the way in shows up as a wrong string.
 */
export const nodeModelImpl = (module: string, pkg: string) => `package impl

import (
	"errors"
	"math"
	"strconv"
	"time"

	api "${module}/${pkg}/api"
	model "${module}/${pkg}/model"
)

type lab struct{}

func NewLab() api.Lab { return lab{} }

// A Rect comes back with its sides swapped, so a Rect decoded as the base, or as a Circle,
// cannot pass for a scaled copy of itself.
func scale(shape model.Base, factor float64) model.Base {
	switch s := shape.(type) {
	case *model.Circle:
		return model.NewCircle(s.Radius * factor)
	case *model.Rect:
		return &model.Rect{Kind: "Rect", W: s.H * factor, H: s.W * factor}
	}
	return nil
}

func (lab) Scale(shape model.Base, factor float64) model.Base { return scale(shape, factor) }

func (lab) Grow(doc model.Doc) model.Doc {
	doc.Title += "+"
	doc.Tags = append(doc.Tags, "grown")
	doc.Grid = append(doc.Grid, []float64{float64(len(doc.Grid))})
	doc.Meta.Value++
	doc.Parts = append(doc.Parts, model.Meta{Key: "added", Value: float64(len(doc.Parts))})
	doc.Big++
	return doc
}

func (lab) BigText(doc model.Doc) string { return strconv.FormatInt(doc.Big, 10) }

func (lab) Find(title string) (model.Doc, bool) {
	if title != "present" {
		return model.Doc{}, false
	}
	return model.Doc{
		Title: "found",
		Tags:  []string{"a"},
		Grid:  [][]float64{{1, 2}, {}},
		Meta:  model.Meta{Key: "k", Value: 1},
		Parts: []model.Meta{},
		Big:   7,
	}, true
}

func (lab) Area(shape model.Base) (float64, error) {
	switch s := shape.(type) {
	case *model.Circle:
		return math.Pi * s.Radius * s.Radius, nil
	case *model.Rect:
		if s.W < 0 {
			return 0, errors.New("negative width")
		}
		return s.W * s.H, nil
	}
	return 0, errors.New("not a shape")
}

func (lab) Open(doc model.Doc) api.Book { return &book{doc: doc} }

func (lab) Close(book api.Book) {}

func (lab) Watch(shape model.Base, watcher api.Watcher) float64 {
	watcher.OnShape(scale(shape, 2))
	watcher.OnDoc(model.Doc{
		Title: "watched",
		Tags:  []string{"x", "y"},
		Grid:  [][]float64{{3}},
		Meta:  model.Meta{Key: "w", Value: 2},
		Parts: []model.Meta{{Key: "p", Value: 3}},
		Big:   9000000000,
	})
	return 2
}

func (lab) Consult(doc model.Doc, oracle api.Oracle) (model.Base, error) {
	picked, err := oracle.Pick(doc)
	if err != nil {
		return nil, err
	}
	return scale(picked, 10), nil
}

func (lab) Ponder(title string, oracle api.Oracle) (string, error) {
	answer, ok, err := oracle.Maybe(title)
	if err != nil {
		return "", err
	}
	if !ok {
		return "nothing", nil
	}
	if c, isCircle := answer.(*model.Circle); isCircle {
		return "circle " + strconv.FormatFloat(c.Radius, 'f', -1, 64), nil
	}
	return "not a circle", nil
}

type book struct{ doc model.Doc }

func (b *book) Later(shape model.Base) (model.Base, error) {
	time.Sleep(30 * time.Millisecond)

	if r, ok := shape.(*model.Rect); ok && r.W == 0 {
		return nil, errors.New("flat")
	}
	return scale(shape, 3), nil
}

func (b *book) Section(filter model.Doc) api.Section { return section{b: b, filter: filter} }

type section struct {
	b      *book
	filter model.Doc
}

func (s section) Heading(suffix string) string {
	return s.filter.Title + "/" + s.b.doc.Title + suffix
}
`;
