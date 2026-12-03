package storage

import (
	"errors"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/nicrepository/nchat/services/file-service/internal/domain"
	"github.com/nicrepository/nchat/services/file-service/internal/guardiantest"
	"github.com/nicrepository/nchat/services/file-service/internal/guardiantls"
	"github.com/nicrepository/nchat/services/file-service/internal/service"
)

func TestReceiptEndpointRejectsInvalidRequestsBeforeSQL(t *testing.T) {
	handler := ReceiptHandler(nil)
	for _, body := range []string{
		"",
		`{"unknown":true}`,
		`{}{}`,
		`{"proof":"` + strings.Repeat("x", receiptRequestLimit) + `"}`,
	} {
		response := httptest.NewRecorder()
		handler.ServeHTTP(response, httptest.NewRequest(http.MethodPost, receiptPath, strings.NewReader(body)))
		if response.Code != http.StatusBadRequest {
			t.Fatalf("invalid request returned %d", response.Code)
		}
	}
	response := httptest.NewRecorder()
	handler.ServeHTTP(response, httptest.NewRequest(http.MethodPost, receiptPath, strings.NewReader(`{"attachment":"invalid"}`)))
	if response.Code != http.StatusUnprocessableEntity {
		t.Fatalf("invalid attachment returned %d", response.Code)
	}
}

func TestReceiptClientRejectsInvalidIdentityAndEndpoint(t *testing.T) {
	if _, err := NewReceiptClient("invalid", guardiantls.Identity{}); err == nil {
		t.Fatal("invalid endpoint accepted")
	}
	if _, err := NewReceiptClient("127.0.0.1:1234", guardiantls.Identity{}); err == nil {
		t.Fatal("missing mTLS identity accepted")
	}
}

func TestReceiptClientFailsClosedOnInvalidVerifierResponse(t *testing.T) {
	serverID, clientID := guardiantest.Pair(t)
	server := httptest.NewUnstartedServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		data, err := decodeReceiptRequest(r.Body)
		if err != nil {
			t.Error("request could not be decoded")
			return
		}
		replyToReceiptFixture(w, data.Proof)
	}))
	serverTLS, err := serverID.Server()
	if err != nil {
		t.Fatal(err)
	}
	server.TLS = serverTLS
	server.StartTLS()
	defer server.Close()
	client, err := NewReceiptClient(server.Listener.Addr().String(), clientID)
	if err != nil {
		t.Fatal(err)
	}
	for _, tc := range []struct {
		proof    string
		expected error
	}{
		{"wrong status", service.ErrScanConflict},
		{"redirect", domain.ErrDependenciesUnavailable},
		{"conflict", service.ErrScanSuperseded},
		{"missing body", io.EOF},
	} {
		_, err := client.MarkScanClean(t.Context(), service.ScanApproval{Receipt: tc.proof})
		if !errors.Is(err, tc.expected) {
			t.Errorf("%s returned %v", tc.proof, err)
		}
	}
	server.Close()
	if _, err := client.MarkScanClean(t.Context(), service.ScanApproval{}); !errors.Is(err, domain.ErrDependenciesUnavailable) {
		t.Fatalf("unavailable verifier returned %v", err)
	}
}

func replyToReceiptFixture(w http.ResponseWriter, fixture string) {
	switch fixture {
	case "wrong status":
		_, _ = io.WriteString(w, `{"Status":"rejected"}`)
	case "redirect":
		w.Header().Set("Location", "/other")
		w.WriteHeader(http.StatusFound)
	case "conflict":
		w.WriteHeader(http.StatusConflict)
	default:
		w.WriteHeader(http.StatusOK)
	}
}
