package main

/*
#cgo pkg-config: opus
#include <opus/opus.h>

static int opus_enc_configure(OpusEncoder *enc, int bitrate, int complexity, int loss_perc) {
    int err;
    err = opus_encoder_ctl(enc, OPUS_SET_BITRATE(bitrate));
    if (err != OPUS_OK) return err;
    err = opus_encoder_ctl(enc, OPUS_SET_INBAND_FEC(1));
    if (err != OPUS_OK) return err;
    err = opus_encoder_ctl(enc, OPUS_SET_PACKET_LOSS_PERC(loss_perc));
    if (err != OPUS_OK) return err;
    err = opus_encoder_ctl(enc, OPUS_SET_SIGNAL(OPUS_SIGNAL_VOICE));
    if (err != OPUS_OK) return err;
    err = opus_encoder_ctl(enc, OPUS_SET_COMPLEXITY(complexity));
    if (err != OPUS_OK) return err;
    err = opus_encoder_ctl(enc, OPUS_SET_DTX(0));
    if (err != OPUS_OK) return err;
    return OPUS_OK;
}

static int opus_dec_last_packet_duration(OpusDecoder *dec, opus_int32 *out) {
    return opus_decoder_ctl(dec, OPUS_GET_LAST_PACKET_DURATION(out));
}
*/
import "C"

import (
	"fmt"
	"sync"
)

const (
	SampleRate         = 48000
	Channels           = 1
	FrameSamples       = 960
	FrameBytes         = FrameSamples * 2
	MaxDecodeSamples   = 5760
	MaxOpusPacketBytes = 1275
)

type OpusEncoder struct {
	mu  sync.Mutex
	enc *C.OpusEncoder
}

func NewOpusEncoder() (*OpusEncoder, error) {
	var errCode C.int
	enc := C.opus_encoder_create(C.opus_int32(SampleRate), C.int(Channels), C.OPUS_APPLICATION_VOIP, &errCode)
	if errCode != C.OPUS_OK || enc == nil {
		return nil, fmt.Errorf("opus_encoder_create failed: %s (%d)", C.GoString(C.opus_strerror(errCode)), int(errCode))
	}
	if cfgErr := C.opus_enc_configure(enc, 32000, 5, 10); cfgErr != C.OPUS_OK {
		C.opus_encoder_destroy(enc)
		return nil, fmt.Errorf("opus_enc_configure failed: %s (%d)", C.GoString(C.opus_strerror(cfgErr)), int(cfgErr))
	}
	return &OpusEncoder{enc: enc}, nil
}

func (e *OpusEncoder) Encode(pcm []int16, out []byte) (int, error) {
	e.mu.Lock()
	defer e.mu.Unlock()
	if e.enc == nil {
		return 0, fmt.Errorf("opus encoder is closed")
	}
	if len(pcm) != FrameSamples {
		return 0, fmt.Errorf("invalid pcm frame size: got %d, want %d", len(pcm), FrameSamples)
	}
	if len(out) == 0 {
		return 0, fmt.Errorf("output buffer is empty")
	}
	n := C.opus_encode(
		e.enc,
		(*C.opus_int16)(&pcm[0]),
		C.int(len(pcm)),
		(*C.uchar)(&out[0]),
		C.opus_int32(len(out)),
	)
	if n < 0 {
		return 0, fmt.Errorf("opus_encode failed: %s (%d)", C.GoString(C.opus_strerror(n)), int(n))
	}
	return int(n), nil
}

func (e *OpusEncoder) Close() {
	e.mu.Lock()
	defer e.mu.Unlock()
	if e.enc != nil {
		C.opus_encoder_destroy(e.enc)
		e.enc = nil
	}
}

type OpusDecoder struct {
	mu  sync.Mutex
	dec *C.OpusDecoder
}

func NewOpusDecoder() (*OpusDecoder, error) {
	var errCode C.int
	dec := C.opus_decoder_create(C.opus_int32(SampleRate), C.int(Channels), &errCode)
	if errCode != C.OPUS_OK || dec == nil {
		return nil, fmt.Errorf("opus_decoder_create failed: %s (%d)", C.GoString(C.opus_strerror(errCode)), int(errCode))
	}
	return &OpusDecoder{dec: dec}, nil
}

func (d *OpusDecoder) Decode(packet []byte, out []int16) (int, error) {
	d.mu.Lock()
	defer d.mu.Unlock()
	if d.dec == nil {
		return 0, fmt.Errorf("opus decoder is closed")
	}
	if len(packet) == 0 {
		return 0, fmt.Errorf("empty opus packet")
	}
	if len(out) == 0 {
		return 0, fmt.Errorf("output pcm buffer is empty")
	}
	n := C.opus_decode(
		d.dec,
		(*C.uchar)(&packet[0]),
		C.opus_int32(len(packet)),
		(*C.opus_int16)(&out[0]),
		C.int(len(out)),
		0,
	)
	if n < 0 {
		return 0, fmt.Errorf("opus_decode failed: %s (%d)", C.GoString(C.opus_strerror(n)), int(n))
	}
	return int(n), nil
}

func (d *OpusDecoder) DecodeFEC(nextPacket []byte, out []int16) (int, error) {
	d.mu.Lock()
	defer d.mu.Unlock()
	if d.dec == nil {
		return 0, fmt.Errorf("opus decoder is closed")
	}
	if len(nextPacket) == 0 {
		return 0, fmt.Errorf("empty next opus packet")
	}
	if len(out) < FrameSamples {
		return 0, fmt.Errorf("output pcm buffer too small for FEC: %d", len(out))
	}
	n := C.opus_decode(
		d.dec,
		(*C.uchar)(&nextPacket[0]),
		C.opus_int32(len(nextPacket)),
		(*C.opus_int16)(&out[0]),
		C.int(FrameSamples),
		1,
	)
	if n < 0 {
		return 0, fmt.Errorf("opus_decode FEC failed: %s (%d)", C.GoString(C.opus_strerror(n)), int(n))
	}
	return int(n), nil
}

func (d *OpusDecoder) DecodePLC(out []int16) (int, error) {
	d.mu.Lock()
	defer d.mu.Unlock()
	if d.dec == nil {
		return 0, fmt.Errorf("opus decoder is closed")
	}
	if len(out) < FrameSamples {
		return 0, fmt.Errorf("output pcm buffer too small for PLC: %d", len(out))
	}
	n := C.opus_decode(d.dec, nil, 0, (*C.opus_int16)(&out[0]), C.int(FrameSamples), 0)
	if n < 0 {
		return 0, fmt.Errorf("opus_decode PLC failed: %s (%d)", C.GoString(C.opus_strerror(n)), int(n))
	}
	return int(n), nil
}

func (d *OpusDecoder) LastPacketDuration() (int, error) {
	d.mu.Lock()
	defer d.mu.Unlock()
	if d.dec == nil {
		return 0, fmt.Errorf("opus decoder is closed")
	}
	var dur C.opus_int32
	if errCode := C.opus_dec_last_packet_duration(d.dec, &dur); errCode != C.OPUS_OK {
		return 0, fmt.Errorf("opus_dec_last_packet_duration failed: %s", C.GoString(C.opus_strerror(errCode)))
	}
	return int(dur), nil
}

func (d *OpusDecoder) Close() {
	d.mu.Lock()
	defer d.mu.Unlock()
	if d.dec != nil {
		C.opus_decoder_destroy(d.dec)
		d.dec = nil
	}
}
