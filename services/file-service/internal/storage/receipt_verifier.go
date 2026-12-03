package storage

import (
	"context"
	"crypto/ed25519"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"time"

	"github.com/nicrepository/nchat/services/file-service/internal/domain"
	"github.com/nicrepository/nchat/services/file-service/internal/scanreceipt"
	"github.com/nicrepository/nchat/services/file-service/internal/service"
)

const receiptPath = "/verdict"
const receiptRequestLimit = 4096

type receiptRequest struct {
	Attachment string `json:"attachment"`
	Workspace  string `json:"workspace"`
	Claim      string `json:"claim"`
	Verdict    string `json:"verdict"`
	Proof      string `json:"proof"`
}

const persistScanReceiptQuery = `SELECT result_status,result_preview,result_outcome
 FROM files.persist_scan_receipt($1,$2,$3,$4,$5,$6)`

// ReceiptHandler runs only under the verifier identity on a mutually
// authenticated listener. SQL checks the bound content and the current claim.
func ReceiptHandler(fence TransactionFence) http.Handler {
	mux := http.NewServeMux()
	mux.HandleFunc("POST "+receiptPath, func(w http.ResponseWriter, r *http.Request) {
		input, err := decodeReceiptRequest(http.MaxBytesReader(w, r.Body, receiptRequestLimit))
		if err != nil {
			w.WriteHeader(http.StatusBadRequest)
			return
		}
		ctx, cancel := context.WithTimeout(r.Context(), 5*time.Second)
		defer cancel()
		state, err := verifyAndPersist(ctx, fence, input)
		if err != nil {
			w.WriteHeader(receiptErrorStatus(err))
			return
		}
		w.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode(state)
	})
	return mux
}

func decodeReceiptRequest(body io.Reader) (receiptRequest, error) {
	var request receiptRequest
	dec := json.NewDecoder(body)
	dec.DisallowUnknownFields()
	if err := dec.Decode(&request); err != nil {
		return request, err
	}
	if dec.Decode(new(any)) != io.EOF {
		return request, scanreceipt.ErrReceipt
	}
	return request, nil
}

func verifyAndPersist(ctx context.Context, fence TransactionFence, request receiptRequest) (service.AttachmentLifecycleState, error) {
	claim, err := scanreceipt.ParseClaim(request.Attachment, request.Workspace, request.Claim, "1")
	if err != nil {
		return service.AttachmentLifecycleState{}, err
	}
	key, err := attachmentFenceKey(claim.Attachment.String())
	if err != nil {
		return service.AttachmentLifecycleState{}, err
	}
	return fence.WithinTransaction(ctx, key, func(q TransactionalQuerier) (service.AttachmentLifecycleState, error) {
		if request.Verdict == "rejected" && request.Proof == "" {
			return executeScanAttempt(ctx, q, persistScanReceiptQuery, claim.Attachment, claim.Workspace, claim.Token, "rejected", nil, nil)
		}
		kid, raw, proof, err := scanreceipt.Verify(request.Proof, func(kid string) (ed25519.PublicKey, error) {
			var public []byte
			err := q.QueryRow(ctx, "SELECT files.current_scan_receipt_key($1)", kid).Scan(&public)
			return ed25519.PublicKey(public), err
		})
		if err != nil {
			return service.AttachmentLifecycleState{}, err
		}
		if !matchesReceiptClaim(claim, request.Verdict, proof) {
			return service.AttachmentLifecycleState{}, scanreceipt.ErrReceipt
		}
		return executeScanAttempt(ctx, q, persistScanReceiptQuery, claim.Attachment, claim.Workspace, claim.Token, proof.Verdict, kid, json.RawMessage(raw))
	})
}

func matchesReceiptClaim(c scanreceipt.Claim, verdict string, p scanreceipt.Payload) bool {
	return p.Attachment == c.Attachment && p.Workspace == c.Workspace && p.Token == c.Token &&
		p.Verdict == verdict && (verdict == "clean" || verdict == "rejected")
}

func receiptErrorStatus(err error) int {
	switch {
	case errors.Is(err, scanreceipt.ErrReceipt), errors.Is(err, service.ErrSignaturePolicyInvalid), errors.Is(err, service.ErrSignaturePolicyInactive):
		return http.StatusUnprocessableEntity
	case errors.Is(err, service.ErrScanSuperseded), errors.Is(err, service.ErrScanAlreadyRecorded), errors.Is(err, domain.ErrNotFound):
		return http.StatusConflict
	default:
		return http.StatusServiceUnavailable
	}
}
