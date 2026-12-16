package main

import (
	"bytes"
	"encoding/binary"
	"errors"
	"fmt"
	"io"
	"strings"
)

const (
	tlsRecordHandshake    = 0x16
	tlsHandshakeClientHel = 0x01
	tlsExtServerName      = 0x0000
	tlsServerNameHostName = 0x00
	maxClientHelloBytes   = 16384
)

// PeekClientHelloSNI reads the first TLS record from r, extracts the SNI host name
// from the ClientHello extension, and returns the SNI (lower-cased) along with all
// bytes read so the caller can replay them to the upstream untouched.
func PeekClientHelloSNI(r io.Reader) (string, []byte, error) {
	var buf bytes.Buffer
	tee := io.TeeReader(r, &buf)

	var hdr [5]byte
	if _, err := io.ReadFull(tee, hdr[:]); err != nil {
		return "", nil, fmt.Errorf("read TLS record header: %w", err)
	}
	if hdr[0] != tlsRecordHandshake {
		return "", nil, errors.New("not a TLS handshake record")
	}
	recLen := int(binary.BigEndian.Uint16(hdr[3:5]))
	if recLen == 0 || recLen > maxClientHelloBytes {
		return "", nil, fmt.Errorf("invalid TLS record length %d", recLen)
	}

	payload := make([]byte, recLen)
	if _, err := io.ReadFull(tee, payload); err != nil {
		return "", nil, fmt.Errorf("read TLS record payload: %w", err)
	}

	sni, err := parseClientHelloSNI(payload)
	if err != nil {
		return "", nil, err
	}
	return sni, buf.Bytes(), nil
}

func parseClientHelloSNI(b []byte) (string, error) {
	if len(b) < 4 || b[0] != tlsHandshakeClientHel {
		return "", errors.New("not a TLS ClientHello")
	}
	hsLen := int(b[1])<<16 | int(b[2])<<8 | int(b[3])
	if hsLen+4 > len(b) {
		return "", errors.New("truncated TLS ClientHello")
	}
	p := b[4 : 4+hsLen]

	// Skip legacy_version (2) + random (32).
	if len(p) < 34 {
		return "", errors.New("short ClientHello")
	}
	p = p[34:]

	// Skip session_id (1-byte len + bytes).
	if len(p) < 1 || len(p) < 1+int(p[0]) {
		return "", errors.New("short ClientHello session_id")
	}
	p = p[1+int(p[0]):]

	// Skip cipher_suites (2-byte len + bytes).
	if len(p) < 2 {
		return "", errors.New("short ClientHello cipher_suites")
	}
	csLen := int(binary.BigEndian.Uint16(p[:2]))
	if len(p) < 2+csLen {
		return "", errors.New("truncated ClientHello cipher_suites")
	}
	p = p[2+csLen:]

	// Skip compression_methods (1-byte len + bytes).
	if len(p) < 1 || len(p) < 1+int(p[0]) {
		return "", errors.New("short ClientHello compression_methods")
	}
	p = p[1+int(p[0]):]

	// Extensions block (2-byte len + extensions).
	if len(p) < 2 {
		return "", errors.New("ClientHello has no extensions")
	}
	extLen := int(binary.BigEndian.Uint16(p[:2]))
	if len(p) < 2+extLen {
		return "", errors.New("truncated ClientHello extensions")
	}
	exts := p[2 : 2+extLen]

	for len(exts) >= 4 {
		extType := binary.BigEndian.Uint16(exts[0:2])
		eLen := int(binary.BigEndian.Uint16(exts[2:4]))
		if len(exts) < 4+eLen {
			return "", errors.New("truncated ClientHello extension")
		}
		extData := exts[4 : 4+eLen]
		exts = exts[4+eLen:]

		if extType != tlsExtServerName {
			continue
		}
		if len(extData) < 2 {
			return "", errors.New("short SNI extension")
		}
		listLen := int(binary.BigEndian.Uint16(extData[0:2]))
		if len(extData) < 2+listLen {
			return "", errors.New("truncated SNI list")
		}
		list := extData[2 : 2+listLen]
		for len(list) >= 3 {
			nameType := list[0]
			nameLen := int(binary.BigEndian.Uint16(list[1:3]))
			if len(list) < 3+nameLen {
				return "", errors.New("truncated SNI entry")
			}
			if nameType == tlsServerNameHostName {
				return strings.ToLower(strings.TrimSuffix(string(list[3:3+nameLen]), ".")), nil
			}
			list = list[3+nameLen:]
		}
	}
	return "", errors.New("ClientHello missing SNI extension")
}
