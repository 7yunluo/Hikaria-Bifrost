package main

import (
	"math"
	"testing"
)

func TestOpusEncodeDecodePreservesSignal(t *testing.T) {
	enc, err := NewOpusEncoder()
	if err != nil {
		t.Fatalf("NewOpusEncoder: %v", err)
	}
	defer enc.Close()

	dec, err := NewOpusDecoder()
	if err != nil {
		t.Fatalf("NewOpusDecoder: %v", err)
	}
	defer dec.Close()

	pcm := make([]int16, FrameSamples)
	packet := make([]byte, MaxOpusPacketBytes)
	decoded := make([]int16, MaxDecodeSamples)

	var lastEnergy float64
	for frame := 0; frame < 5; frame++ {
		for i := 0; i < FrameSamples; i++ {
			sampleIdx := frame*FrameSamples + i
			pcm[i] = int16(12000 * math.Sin(2*math.Pi*440*float64(sampleIdx)/float64(SampleRate)))
		}
		nBytes, err := enc.Encode(pcm, packet)
		if err != nil {
			t.Fatalf("Encode frame %d: %v", frame, err)
		}
		if nBytes <= 0 || nBytes > MaxOpusPacketBytes {
			t.Fatalf("unexpected encoded size: %d", nBytes)
		}
		nSamples, err := dec.Decode(packet[:nBytes], decoded)
		if err != nil {
			t.Fatalf("Decode frame %d: %v", frame, err)
		}
		if nSamples != FrameSamples {
			t.Fatalf("decoded samples = %d, want %d", nSamples, FrameSamples)
		}
		var sumSq float64
		for i := 0; i < nSamples; i++ {
			v := float64(decoded[i])
			sumSq += v * v
		}
		lastEnergy = math.Sqrt(sumSq / float64(nSamples))
	}

	if lastEnergy < 2000 {
		t.Fatalf("decoded RMS energy too low: %.2f", lastEnergy)
	}

	plcSamples, err := dec.DecodePLC(decoded)
	if err != nil {
		t.Fatalf("DecodePLC: %v", err)
	}
	if plcSamples != FrameSamples {
		t.Fatalf("PLC samples = %d, want %d", plcSamples, FrameSamples)
	}

	enc.Close()
	enc.Close()
	dec.Close()
	dec.Close()
}
