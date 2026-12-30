package core

import "errors"

// NSMDevicePath is where the Nitro Security Module device lives.
const NSMDevicePath = "/dev/nsm"

// NSMDocumentRequest is the CBOR request body the NSM expects.
//
// The driver API wraps the request in an outer {"Attestation": {...}} map.
// It is encoded by hand instead of pulling in a CBOR dependency for one fixed
// shape: an inner map of at most four known keys, all with byte-string values.
type NSMDocumentRequest struct {
	// Nonce is the caller's fresh nonce.
	Nonce []byte
	// PublicKey is the session key to bind into the document.
	PublicKey []byte
	// UserData is optional additional signed data. It stays empty here.
	UserData []byte
	// TimestampMS is optional and unused here; it is kept so the shape of the
	// request is documented.
	TimestampMS *uint64
}

// Encode produces the CBOR that goes into the NSM driver request.
func (r NSMDocumentRequest) Encode() []byte {
	fields := 0
	if len(r.UserData) > 0 {
		fields++
	}
	if len(r.Nonce) > 0 {
		fields++
	}
	if len(r.PublicKey) > 0 {
		fields++
	}
	if r.TimestampMS != nil {
		fields++
	}
	encoded := cborHeader(0x05, 1)
	encoded = append(encoded, cborText("Attestation")...)
	encoded = append(encoded, cborHeader(0x05, uint64(fields))...)
	if len(r.UserData) > 0 {
		encoded = append(encoded, cborText("user_data")...)
		encoded = append(encoded, cborBytes(r.UserData)...)
	}
	if len(r.Nonce) > 0 {
		encoded = append(encoded, cborText("nonce")...)
		encoded = append(encoded, cborBytes(r.Nonce)...)
	}
	if len(r.PublicKey) > 0 {
		encoded = append(encoded, cborText("public_key")...)
		encoded = append(encoded, cborBytes(r.PublicKey)...)
	}
	if r.TimestampMS != nil {
		encoded = append(encoded, cborText("timestamp")...)
		encoded = append(encoded, cborHeader(0x00, *r.TimestampMS)...)
	}
	return encoded
}

// cborHeader encodes major type and value.
func cborHeader(major byte, value uint64) []byte {
	switch {
	case value < 24:
		return []byte{major<<5 | byte(value)}
	case value <= 0xff:
		return []byte{major<<5 | 24, byte(value)}
	case value <= 0xffff:
		return []byte{major<<5 | 25, byte(value >> 8), byte(value)}
	case value <= 0xffffffff:
		return []byte{major<<5 | 26, byte(value >> 24), byte(value >> 16), byte(value >> 8), byte(value)}
	default:
		return []byte{
			major<<5 | 27,
			byte(value >> 56), byte(value >> 48), byte(value >> 40), byte(value >> 32),
			byte(value >> 24), byte(value >> 16), byte(value >> 8), byte(value),
		}
	}
}

func cborBytes(value []byte) []byte {
	return append(cborHeader(0x02, uint64(len(value))), value...)
}

func cborText(value string) []byte {
	return append(cborHeader(0x03, uint64(len(value))), value...)
}

// DecodeNSMDocument extracts the `document` byte string from an NSM response.
//
// The driver API wraps the response in {"Attestation": {"document": bstr}}.
func DecodeNSMDocument(response []byte) ([]byte, error) {
	reader := cborReader{buffer: response}
	count, err := reader.header(0x05)
	if err != nil {
		return nil, err
	}
	var document []byte
	attestationFound := false
	for index := uint64(0); index < count; index++ {
		key, err := reader.text()
		if err != nil {
			return nil, err
		}
		if key != "Attestation" {
			if err := reader.skip(); err != nil {
				return nil, err
			}
			continue
		}
		attestationFound = true
		innerCount, err := reader.header(0x05)
		if err != nil {
			return nil, err
		}
		for innerIndex := uint64(0); innerIndex < innerCount; innerIndex++ {
			innerKey, err := reader.text()
			if err != nil {
				return nil, err
			}
			if innerKey == "document" {
				value, err := reader.bytes()
				if err != nil {
					return nil, err
				}
				document = value
				continue
			}
			if err := reader.skip(); err != nil {
				return nil, err
			}
		}
	}
	if !attestationFound {
		return nil, errors.New("nsm response has no Attestation envelope")
	}
	if document == nil {
		return nil, errors.New("nsm response has no document")
	}
	return document, nil
}

type cborReader struct {
	buffer []byte
	offset int
}

func (r *cborReader) header(major byte) (uint64, error) {
	if r.offset >= len(r.buffer) {
		return 0, errors.New("cbor: truncated")
	}
	first := r.buffer[r.offset]
	r.offset++
	if first>>5 != major {
		return 0, errors.New("cbor: unexpected major type")
	}
	return r.value(first & 0x1f)
}

func (r *cborReader) value(additional byte) (uint64, error) {
	switch {
	case additional < 24:
		return uint64(additional), nil
	case additional == 24:
		bytes, err := r.take(1)
		if err != nil {
			return 0, err
		}
		return uint64(bytes[0]), nil
	case additional == 25:
		bytes, err := r.take(2)
		if err != nil {
			return 0, err
		}
		return uint64(bytes[0])<<8 | uint64(bytes[1]), nil
	case additional == 26:
		bytes, err := r.take(4)
		if err != nil {
			return 0, err
		}
		return uint64(bytes[0])<<24 | uint64(bytes[1])<<16 | uint64(bytes[2])<<8 | uint64(bytes[3]), nil
	case additional == 27:
		bytes, err := r.take(8)
		if err != nil {
			return 0, err
		}
		var value uint64
		for _, byteValue := range bytes {
			value = value<<8 | uint64(byteValue)
		}
		return value, nil
	default:
		return 0, errors.New("cbor: unsupported length")
	}
}

func (r *cborReader) take(count uint64) ([]byte, error) {
	if count > uint64(len(r.buffer)-r.offset) {
		return nil, errors.New("cbor: truncated")
	}
	bytes := r.buffer[r.offset : r.offset+int(count)]
	r.offset += int(count)
	return bytes, nil
}

func (r *cborReader) bytes() ([]byte, error) {
	length, err := r.header(0x02)
	if err != nil {
		return nil, err
	}
	return r.take(length)
}

func (r *cborReader) text() (string, error) {
	length, err := r.header(0x03)
	if err != nil {
		return "", err
	}
	bytes, err := r.take(length)
	if err != nil {
		return "", err
	}
	return string(bytes), nil
}

// skip advances past one value of any supported type.
func (r *cborReader) skip() error {
	if r.offset >= len(r.buffer) {
		return errors.New("cbor: truncated")
	}
	major := r.buffer[r.offset] >> 5
	additional := r.buffer[r.offset] & 0x1f
	r.offset++
	switch major {
	case 0x00:
		_, err := r.value(additional)
		return err
	case 0x01:
		_, err := r.value(additional)
		return err
	case 0x02, 0x03:
		length, err := r.value(additional)
		if err != nil {
			return err
		}
		_, err = r.take(length)
		return err
	case 0x04:
		count, err := r.value(additional)
		if err != nil {
			return err
		}
		for index := uint64(0); index < count; index++ {
			if err := r.skip(); err != nil {
				return err
			}
		}
		return nil
	case 0x05:
		count, err := r.value(additional)
		if err != nil {
			return err
		}
		for index := uint64(0); index < count; index++ {
			if err := r.skip(); err != nil {
				return err
			}
			if err := r.skip(); err != nil {
				return err
			}
		}
		return nil
	default:
		return errors.New("cbor: unsupported type")
	}
}
