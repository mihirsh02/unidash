package main

import (
	"bufio"
	"context"
	"fmt"
	"io"
	"log"
	"os"
	"os/exec"
	"sort"
	"strconv"
	"strings"
	"sync"
	"time"
)

// Metrics is a Prometheus text-format page under construction. Series of one
// name are kept together and get one TYPE line, which is all Prometheus needs.
type Metrics struct {
	order []string
	types map[string]string
	lines map[string][]string
}

func NewMetrics() *Metrics {
	return &Metrics{types: map[string]string{}, lines: map[string][]string{}}
}

// L builds a label set from alternating name, value pairs.
func L(kv ...string) [][2]string {
	out := make([][2]string, 0, len(kv)/2)
	for i := 0; i+1 < len(kv); i += 2 {
		out = append(out, [2]string{kv[i], kv[i+1]})
	}
	return out
}

func (m *Metrics) add(typ, name string, labels [][2]string, v float64) {
	if _, ok := m.types[name]; !ok {
		m.order = append(m.order, name)
		m.types[name] = typ
	}
	var b strings.Builder
	b.WriteString(name)
	if len(labels) > 0 {
		b.WriteByte('{')
		for i, l := range labels {
			if i > 0 {
				b.WriteByte(',')
			}
			b.WriteString(l[0])
			b.WriteString(`="`)
			b.WriteString(escape(l[1]))
			b.WriteByte('"')
		}
		b.WriteByte('}')
	}
	b.WriteByte(' ')
	b.WriteString(strconv.FormatFloat(v, 'g', -1, 64))
	m.lines[name] = append(m.lines[name], b.String())
}

func (m *Metrics) Gauge(name string, labels [][2]string, v float64) { m.add("gauge", name, labels, v) }
func (m *Metrics) Counter(name string, labels [][2]string, v float64) {
	m.add("counter", name, labels, v)
}

// Merge appends another page's series (used for cached collectors).
func (m *Metrics) Merge(o *Metrics) {
	if o == nil {
		return
	}
	for _, n := range o.order {
		if _, ok := m.types[n]; !ok {
			m.order = append(m.order, n)
			m.types[n] = o.types[n]
		}
		m.lines[n] = append(m.lines[n], o.lines[n]...)
	}
}

func (m *Metrics) WriteTo(w io.Writer) (int64, error) {
	b := bufio.NewWriterSize(w, 32<<10)
	sort.Strings(m.order)
	for _, n := range m.order {
		fmt.Fprintf(b, "# TYPE %s %s\n", n, m.types[n])
		for _, l := range m.lines[n] {
			b.WriteString(l)
			b.WriteByte('\n')
		}
	}
	return 0, b.Flush() // nothing reads the count
}

// slowCache holds collectors too costly to run per scrape (package updates,
// Windows Update). They run on their own timer in a child process — the
// Windows Update client alone would otherwise stay resident in the agent at
// ~20 MB — and the page it prints is served from here.
type slowCache struct {
	cfgPath  string
	cmd      string // the agent's subcommand that prints the page
	interval time.Duration
	mu       sync.Mutex
	page     []byte
}

func newSlowCache(cfgPath, cmd string, interval time.Duration) *slowCache {
	return &slowCache{cfgPath: cfgPath, cmd: cmd, interval: interval}
}

func (s *slowCache) get() []byte {
	if s == nil {
		return nil
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.page
}

func (s *slowCache) refresh() {
	exe, err := os.Executable()
	if err != nil {
		return
	}
	ctx, cancel := context.WithTimeout(context.Background(), 30*time.Minute)
	defer cancel()
	cmd := exec.CommandContext(ctx, exe, "-config", s.cfgPath, s.cmd)
	cmd.Stderr = os.Stderr
	out, err := cmd.Output()
	if err != nil {
		log.Printf("%s collectors: %v", s.cmd, err)
		return // keep the last good answer
	}
	s.mu.Lock()
	s.page = out
	s.mu.Unlock()
}

func (s *slowCache) loop(ctx context.Context) {
	for {
		s.refresh()
		select {
		case <-ctx.Done():
			return
		case <-time.After(s.interval):
		}
	}
}

var labelEscaper = strings.NewReplacer(`\`, `\\`, `"`, `\"`, "\n", `\n`)

func escape(s string) string { return labelEscaper.Replace(s) }
