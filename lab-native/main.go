package main

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/netip"
	"net/url"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"time"
)

const declinedExit = 3

func sandboxCall(bubblewrap string, input []byte, workerArgs ...string) ([]byte, error) {
	if !filepath.IsAbs(bubblewrap) {
		return nil, errors.New("sandbox path must be absolute")
	}
	binary, err := os.Executable()
	if err != nil {
		return nil, err
	}
	ctx, cancel := context.WithTimeout(context.Background(), 1500*time.Millisecond)
	defer cancel()
	args := []string{"--as=1073741824:1073741824", "--cpu=2:2", "--fsize=0:0", "--", bubblewrap, "--unshare-all", "--unshare-user", "--disable-userns", "--assert-userns-disabled", "--die-with-parent", "--new-session", "--clearenv", "--setenv", "SPINDLE_LAB_SANDBOX", "1", "--cap-drop", "ALL", "--ro-bind", binary, "/worker", "--chdir", "/", "/worker"}
	cmd := exec.CommandContext(ctx, "/usr/bin/prlimit", append(args, workerArgs...)...)
	cmd.Env = []string{"SPINDLE_TEST_SENTINEL=outer"}
	cmd.WaitDelay = 200 * time.Millisecond
	cmd.Stdin = bytes.NewReader(input)
	stdout, stderr := &capped{limit: 1 << 20}, &capped{limit: 4096}
	cmd.Stdout, cmd.Stderr = stdout, stderr
	err = cmd.Run()
	if err != nil {
		return nil, fmt.Errorf("isolated worker: %w: %s", err, stderr.data.String())
	}
	return stdout.data.Bytes(), nil
}

type capped struct {
	data  bytes.Buffer
	limit int
}

func (c *capped) Write(p []byte) (int, error) {
	if c.data.Len()+len(p) > c.limit {
		return 0, errors.New("worker output limit exceeded")
	}
	return c.data.Write(p)
}

func sandboxProbe(bubblewrap, address string) ([]byte, error) {
	target, err := netip.ParseAddrPort(address)
	if err != nil || target.Addr() != netip.AddrFrom4([4]byte{127, 0, 0, 1}) || target.Port() == 0 {
		return nil, errors.New("probe needs a numeric loopback address")
	}
	live, err := net.DialTimeout("tcp4", address, 500*time.Millisecond)
	if err != nil {
		return nil, fmt.Errorf("probe needs a live host listener: %w", err)
	}
	live.Close()
	if _, err := os.Stat("/etc/hosts"); err != nil {
		return nil, fmt.Errorf("probe needs a host file to look for: %w", err)
	}
	output, err := sandboxCall(bubblewrap, nil, "--probe-worker", address)
	if err != nil {
		return nil, err
	}
	after, err := net.DialTimeout("tcp4", address, 500*time.Millisecond)
	if err != nil {
		return nil, fmt.Errorf("host listener stopped during the probe: %w", err)
	}
	after.Close()
	return output, nil
}

func probe(address string) error {
	parsed, err := net.ResolveTCPAddr("tcp4", address)
	if err != nil || !parsed.IP.Equal(net.IPv4(127, 0, 0, 1)) || parsed.Port == 0 {
		return errors.New("probe needs loopback test address")
	}
	client, err := net.DialTimeout("tcp4", address, 100*time.Millisecond)
	if err == nil {
		client.Close()
		return errors.New("host loopback was reachable")
	}
	if _, err := os.ReadFile("/etc/hosts"); !errors.Is(err, os.ErrNotExist) {
		return errors.New("unexpected filesystem view")
	}
	if _, ok := os.LookupEnv("SPINDLE_TEST_SENTINEL"); ok {
		return errors.New("unexpected inherited environment")
	}
	return json.NewEncoder(os.Stdout).Encode(map[string]bool{"host_loopback_denied": true, "host_example_file_absent": true, "env_cleared": true})
}

func load(client *http.Client, uri string, expected []byte) error {
	resp, err := client.Get(uri)
	if err != nil {
		return err
	}
	defer resp.Body.Close()
	data, err := io.ReadAll(io.LimitReader(resp.Body, int64(len(expected)+1)))
	if err != nil {
		return err
	}
	if resp.StatusCode != 200 || !bytes.Equal(data, expected) {
		return errors.New("only the bundled loopback pages are accepted")
	}
	return nil
}

func verify(arg string) (string, error) {
	target, err := url.Parse(arg)
	if err != nil || target.Scheme != "http" || target.Hostname() != "127.0.0.1" || target.Port() == "" || target.User != nil || target.RawQuery != "" || target.Fragment != "" {
		return "", errors.New("expected a local page URL like http://127.0.0.1:PORT/pages/NAME.html")
	}
	name, ok := strings.CutPrefix(target.Path, "/pages/")
	name, tail := strings.CutSuffix(name, ".html")
	if !ok || !tail || !knownPage(name) {
		return "", errors.New("unknown bundled page")
	}
	client := &http.Client{Timeout: 2 * time.Second, Transport: &http.Transport{DisableCompression: true}, CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }}
	files, err := pageFiles(name)
	if err != nil {
		return "", err
	}
	for path, data := range files {
		if err := load(client, target.Scheme+"://"+target.Host+path, data); err != nil {
			return "", err
		}
	}
	return name, nil
}

func emit(name string) error {
	fields, err := runPage(name)
	if err != nil {
		return declined{err}
	}
	return json.NewEncoder(os.Stdout).Encode(fields)
}

type declined struct{ error }

func program(arg string, bubblewrap string) error {
	name, err := verify(arg)
	if err != nil {
		return err
	}
	if bubblewrap == "" {
		return emit(name)
	}
	out, err := sandboxCall(bubblewrap, nil, "--page-worker", name)
	var exit *exec.ExitError
	if errors.As(err, &exit) && exit.ExitCode() == declinedExit {
		return declined{err}
	}
	if err != nil {
		return err
	}
	var fields map[string]string
	if err := json.Unmarshal(out, &fields); err != nil {
		return err
	}
	return json.NewEncoder(os.Stdout).Encode(fields)
}

func main() {
	var err error
	switch {
	case len(os.Args) == 3 && os.Args[1] == "--page-worker":
		if os.Getenv("SPINDLE_LAB_SANDBOX") != "1" {
			err = errors.New("page worker refuses to run outside the sandbox")
			break
		}
		if !knownPage(os.Args[2]) {
			err = errors.New("unknown bundled page")
			break
		}
		err = emit(os.Args[2])
	case len(os.Args) == 3 && os.Args[1] == "--probe-worker":
		err = probe(os.Args[2])
	case len(os.Args) == 4 && os.Args[1] == "--sandbox-probe":
		var data []byte
		data, err = sandboxProbe(os.Args[2], os.Args[3])
		if err == nil {
			_, err = os.Stdout.Write(data)
		}
	case len(os.Args) == 4 && os.Args[1] == "--sandbox":
		if os.Args[2] == "" {
			err = errors.New("sandbox mode needs a sandbox path")
			break
		}
		err = program(os.Args[3], os.Args[2])
	case len(os.Args) == 2 && os.Args[1] == "--serve":
		err = serve(os.Stdin, os.Stdout)
	case len(os.Args) == 3 && os.Args[1] == "--unsandboxed":
		err = program(os.Args[2], "")
	default:
		os.Exit(2)
	}
	if err != nil {
		fmt.Fprintln(os.Stderr, err)
		var d declined
		if errors.As(err, &d) {
			os.Exit(declinedExit)
		}
		os.Exit(1)
	}
}
