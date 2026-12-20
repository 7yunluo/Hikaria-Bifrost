package main

import (
	"context"
	"encoding/binary"
	"io"
	"sync/atomic"
	"testing"
	"time"
)

type chunkedReader struct {
	data  []byte
	pos   int
	chunk int
}

func (c *chunkedReader) Read(p []byte) (int, error) {
	if c.pos >= len(c.data) {
		return 0, io.EOF
	}
	n := c.chunk
	if n > len(p) {
		n = len(p)
	}
	if c.pos+n > len(c.data) {
		n = len(c.data) - c.pos
	}
	copy(p, c.data[c.pos:c.pos+n])
	c.pos += n
	return n, nil
}

func TestReadPCMFramesExactChunking(t *testing.T) {
	totalFrames := 3
	raw := make([]byte, totalFrames*FrameBytes)
	for f := 0; f < totalFrames; f++ {
		for s := 0; s < FrameSamples; s++ {
			off := (f*FrameSamples + s) * 2
			binary.LittleEndian.PutUint16(raw[off:off+2], uint16(int16(f*1000+s)))
		}
	}
	// Append trailing partial bytes that should be ignored on EOF.
	raw = append(raw, 1, 2, 3, 4, 5)

	r := &chunkedReader{data: raw, chunk: 317}
	var count atomic.Uint64
	var gotFirst []int16
	var gotLast int16

	err := readPCMFrames(context.Background(), r, func(pcm []int16) {
		if gotFirst == nil {
			gotFirst = append([]int16(nil), pcm...)
		}
		gotLast = pcm[FrameSamples-1]
	}, &count, nil, 0, 0)

	if err != io.ErrUnexpectedEOF && err != io.EOF {
		t.Fatalf("unexpected err: %v", err)
	}
	if count.Load() != 3 {
		t.Fatalf("frame count = %d, want 3", count.Load())
	}
	if gotFirst[0] != 0 || gotFirst[10] != 10 {
		t.Fatalf("first frame mismatch: [0]=%d [10]=%d", gotFirst[0], gotFirst[10])
	}
	wantLast := int16(2*1000 + (FrameSamples - 1))
	if gotLast != wantLast {
		t.Fatalf("last sample = %d, want %d", gotLast, wantLast)
	}
}

func TestEnqueueDropOldest(t *testing.T) {
	ch := make(chan []int16, uplinkQueueCapacity)
	var drops atomic.Uint64

	for i := 0; i < 7; i++ {
		enqueueDropOldest(ch, []int16{int16(i)}, &drops)
	}
	if drops.Load() != 3 {
		t.Fatalf("drops = %d, want 3", drops.Load())
	}
	var got []int16
	for len(ch) > 0 {
		f := <-ch
		got = append(got, f[0])
	}
	want := []int16{3, 4, 5, 6}
	for i := range want {
		if got[i] != want[i] {
			t.Fatalf("queue[%d] = %d, want %d (full=%v)", i, got[i], want[i], got)
		}
	}
}

func TestPulseBridgeSubprocessCleanup(t *testing.T) {
	bridge := NewPulseBridge(PulseBridgeConfig{
		ParecBinary: "sh",
		ParecArgs:   []string{"-c", "while true; do sleep 1; done"},
		PacatBinary: "sh",
		PacatArgs:   []string{"-c", "cat >/dev/null"},
	})
	if err := bridge.Start(nil); err != nil {
		t.Fatalf("Start: %v", err)
	}
	stats := bridge.Stats()
	if !stats.ParecAlive || !stats.PacatAlive {
		t.Fatalf("expected both processes alive, got %+v", stats)
	}
	bridge.WritePCM(make([]int16, FrameSamples))

	start := time.Now()
	if err := bridge.Close(); err != nil {
		t.Fatalf("Close: %v", err)
	}
	if elapsed := time.Since(start); elapsed > 1500*time.Millisecond {
		t.Fatalf("Close took too long: %v", elapsed)
	}
	after := bridge.Stats()
	if after.ParecAlive || after.PacatAlive {
		t.Fatalf("expected processes stopped after Close, got %+v", after)
	}
}
