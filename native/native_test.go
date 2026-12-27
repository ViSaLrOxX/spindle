package native

import (
	"strings"
	"testing"
)

const sample = `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>Sample</title></head><body><h1 id="t">Loading</h1><ul id="l"></ul><p id="n"></p><script>document.querySelector('#t').textContent='Ready';const l=document.querySelector('#l');for(let i=1;i<=5;i++){const li=document.createElement('li');li.textContent='Item '+i;l.append(li)}document.querySelector('#n').textContent=String(l.children.length);</script></body></html>`

func TestRenderAnswersFields(t *testing.T) {
	got, err := Render(Page{HTML: sample, URL: "http://example.test/page.html", Fields: map[string]string{"t": "#t", "n": "#n", "last": "#l li:last-child"}})
	if err != nil {
		t.Fatal(err)
	}
	if got["t"] != "Ready" || got["n"] != "5" || got["last"] != "Item 5" {
		t.Fatalf("unexpected fields: %v", got)
	}
}

func TestRenderDeclinesRatherThanGuessing(t *testing.T) {
	page := strings.Replace(sample, "</script>", "document.querySelector('#n').textContent=String(document.querySelector('#l').offsetWidth);</script>", 1)
	if got, err := Render(Page{HTML: page, URL: "http://example.test/page.html", Fields: map[string]string{"n": "#n"}}); err == nil {
		t.Fatalf("layout read should decline, got %v", got)
	}
	if _, err := Render(Page{HTML: sample, URL: "http://example.test/page.html", Fields: map[string]string{"missing": "#absent"}}); err == nil {
		t.Fatal("missing field should decline")
	}
}

func TestExternalScriptWithoutResourcesDeclines(t *testing.T) {
	page := strings.Replace(sample, "</body>", `<script src="/app.js"></script></body>`, 1)
	if _, err := Render(Page{HTML: page, URL: "http://example.test/page.html", Fields: map[string]string{"t": "#t"}}); err == nil {
		t.Fatal("unfetched external script should decline")
	}
	got, err := Render(Page{HTML: page, URL: "http://example.test/page.html", Fields: map[string]string{"t": "#t"}, Resources: Resources{"http://example.test/app.js": `document.querySelector('#t').textContent='From app'`}})
	if err != nil {
		t.Fatal(err)
	}
	if got["t"] != "From app" {
		t.Fatalf("external script did not run: %v", got)
	}
}
