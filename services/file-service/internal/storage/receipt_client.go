package storage

import (
	"bytes"
	"context"
	"encoding/json"
	"io"
	"net"
	"net/http"
	"net/url"
	"time"

	"github.com/nicrepository/nchat/services/file-service/internal/domain"
	"github.com/nicrepository/nchat/services/file-service/internal/guardiantls"
	"github.com/nicrepository/nchat/services/file-service/internal/service"
)

// ReceiptClient can submit evidence to the mTLS verifier. It has no approval
// credentials and cannot fall back to the database's preparation contract.
type ReceiptClient struct {
	client   *http.Client
	endpoint string
}

func NewReceiptClient(address string, identity guardiantls.Identity) (*ReceiptClient, error) {
	host, _, err := net.SplitHostPort(address)
	if err != nil || host == "" {
		return nil, domain.ErrDependenciesUnavailable
	}
	options, err := identity.Client()
	if err != nil {
		return nil, err
	}
	endpoint := url.URL{Scheme: "https", Host: address, Path: receiptPath}
	return &ReceiptClient{endpoint: endpoint.String(), client: &http.Client{
		Timeout:       5 * time.Second,
		Transport:     &http.Transport{TLSClientConfig: options, DisableKeepAlives: true, MaxResponseHeaderBytes: 4096},
		CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse },
	}}, nil
}

func (c *ReceiptClient) MarkScanClean(ctx context.Context, a service.ScanApproval) (service.AttachmentLifecycleState, error) {
	return c.persist(ctx, receiptRequest{Attachment: a.AttachmentID, Workspace: a.WorkspaceID, Claim: a.ClaimToken, Verdict: "clean", Proof: a.Receipt})
}

func (c *ReceiptClient) MarkScanRejected(ctx context.Context, a service.ScanRejection) (service.ScanRejectionOutcome, error) {
	return c.persist(ctx, receiptRequest{Attachment: a.AttachmentID, Workspace: a.WorkspaceID, Claim: a.ClaimToken, Verdict: "rejected", Proof: a.Receipt})
}

func (c *ReceiptClient) persist(ctx context.Context, data receiptRequest) (service.AttachmentLifecycleState, error) {
	var state service.AttachmentLifecycleState
	body, err := json.Marshal(data)
	if err != nil {
		return state, err
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, c.endpoint, bytes.NewReader(body))
	if err != nil {
		return state, err
	}
	req.Header.Set("Content-Type", "application/json")
	response, err := c.client.Do(req)
	if err != nil {
		return state, domain.ErrDependenciesUnavailable
	}
	defer func() { _ = response.Body.Close() }()
	if err := receiptStatusError(response.StatusCode); err != nil {
		return state, err
	}
	if err := json.NewDecoder(io.LimitReader(response.Body, 1024)).Decode(&state); err != nil {
		return state, err
	}
	if string(state.Status) != data.Verdict {
		return state, service.ErrScanConflict
	}
	return state, nil
}

func receiptStatusError(status int) error {
	switch status {
	case http.StatusOK:
		return nil
	case http.StatusConflict:
		return service.ErrScanSuperseded
	case http.StatusUnprocessableEntity:
		return service.ErrSignaturePolicyInvalid
	default:
		return domain.ErrDependenciesUnavailable
	}
}
