package main

import (
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"strings"
	"testing"
)

func TestBundledPagesRunOrDecline(t *testing.T) {
	got, err := runPage("es-modules")
	if err != nil || got["m"] != "Total 9" {
		t.Fatalf("modules: %v, %v", got, err)
	}
	got, err = runPage("react")
	if err != nil || got["h"] != "Count 3" {
		t.Fatalf("react: %v, %v", got, err)
	}
	for _, name := range []string{"script-error", "layout-width"} {
		if got, err := runPage(name); err == nil {
			t.Fatalf("%s should decline, got %v", name, got)
		}
	}
}

func TestAlteredResourcesNeverReachJSEngine(t *testing.T) {
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		_, _ = w.Write([]byte("<script>document.title='changed'</script>"))
	}))
	defer server.Close()
	err := program(server.URL+"/pages/text-update.html", "")
	if err == nil || !strings.Contains(err.Error(), "only the bundled loopback pages") {
		t.Fatalf("altered page not rejected: %v", err)
	}
}

func TestEmptySandboxPathNeverRunsUnisolated(t *testing.T) {
	if os.Getenv("SPINDLE_LAB_MAIN") == "1" {
		os.Args = []string{"lab", "--sandbox", "", "http://127.0.0.1:1/dynamic"}
		main()
		return
	}
	cmd := exec.Command(os.Args[0], "-test.run=^TestEmptySandboxPathNeverRunsUnisolated$")
	cmd.Env = append(os.Environ(), "SPINDLE_LAB_MAIN=1")
	out, err := cmd.CombinedOutput()
	if err == nil || !strings.Contains(string(out), "sandbox mode needs a sandbox path") {
		t.Fatalf("empty sandbox path: %v, %s", err, out)
	}
}

func TestOutputLimitAndProbeNeedLiveListener(t *testing.T) {
	if _, err := (&capped{limit: 4}).Write([]byte("12345")); err == nil {
		t.Fatal("oversized output accepted")
	}
	if _, err := sandboxProbe("/nonexistent", "127.0.0.1:1"); err == nil || !strings.Contains(err.Error(), "live host listener") {
		t.Fatalf("dead listener: %v", err)
	}
	if _, err := sandboxProbe("/nonexistent", "localhost:80"); err == nil || !strings.Contains(err.Error(), "numeric loopback") {
		t.Fatalf("name accepted: %v", err)
	}
}
