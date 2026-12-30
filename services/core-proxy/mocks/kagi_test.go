package mocks

import (
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
)

func TestKagiMockServesSearchAndExtract(t *testing.T) {
	kagi := NewKagi()
	server := httptest.NewServer(kagi.Handler())
	defer server.Close()

	request, _ := http.NewRequest(http.MethodPost, server.URL+"/api/v1/search", strings.NewReader(`{"query":"canary-query","workflow":"search","format":"json","limit":1}`))
	request.Header.Set("Authorization", "Bearer test-key")
	response, err := http.DefaultClient.Do(request)
	if err != nil {
		t.Fatalf("search: %v", err)
	}
	body, _ := io.ReadAll(response.Body)
	response.Body.Close()
	if response.StatusCode != http.StatusOK {
		t.Fatalf("search status = %d body=%s", response.StatusCode, body)
	}
	var search struct {
		Data struct {
			Search []struct {
				URL     string `json:"url"`
				Title   string `json:"title"`
				Snippet string `json:"snippet"`
			} `json:"search"`
		} `json:"data"`
	}
	if err := json.Unmarshal(body, &search); err != nil {
		t.Fatalf("search body: %v", err)
	}
	if len(search.Data.Search) != 1 || !strings.HasPrefix(search.Data.Search[0].URL, "https://") {
		t.Fatalf("search results = %+v", search.Data.Search)
	}
	if got := kagi.LastAuthOn("/api/v1/search"); got != "Bearer test-key" {
		t.Fatalf("auth = %q", got)
	}
	if got := string(kagi.LastBodyOn("/api/v1/search")); !strings.Contains(got, "canary-query") {
		t.Fatalf("recorded body = %q", got)
	}

	extractRequest, _ := http.NewRequest(http.MethodPost, server.URL+"/api/v1/extract", strings.NewReader(`{"pages":[{"url":"https://example.com/page"}],"format":"json"}`))
	extractRequest.Header.Set("Authorization", "Bearer test-key")
	extractResponse, err := http.DefaultClient.Do(extractRequest)
	if err != nil {
		t.Fatalf("extract: %v", err)
	}
	extractBody, _ := io.ReadAll(extractResponse.Body)
	extractResponse.Body.Close()
	if extractResponse.StatusCode != http.StatusOK {
		t.Fatalf("extract status = %d body=%s", extractResponse.StatusCode, extractBody)
	}
	var extract struct {
		Data []struct {
			URL      string `json:"url"`
			Markdown string `json:"markdown"`
		} `json:"data"`
	}
	if err := json.Unmarshal(extractBody, &extract); err != nil {
		t.Fatalf("extract body: %v", err)
	}
	if len(extract.Data) != 1 || extract.Data[0].URL != "https://example.com/page" || extract.Data[0].Markdown == "" {
		t.Fatalf("extract data = %+v", extract.Data)
	}
	if kagi.Requests() != 2 || kagi.RequestsOn("/api/v1/search") != 1 || kagi.RequestsOn("/api/v1/extract") != 1 {
		t.Fatalf("counts total=%d", kagi.Requests())
	}
}

func TestKagiMockRejectsMissingAuthMalformedBodyAndStatus(t *testing.T) {
	kagi := NewKagi()
	server := httptest.NewServer(kagi.Handler())
	defer server.Close()

	response, err := http.Post(server.URL+"/api/v1/search", "application/json", strings.NewReader(`{"query":"x"}`))
	if err != nil {
		t.Fatalf("post: %v", err)
	}
	response.Body.Close()
	if response.StatusCode != http.StatusUnauthorized {
		t.Fatalf("missing auth status = %d", response.StatusCode)
	}

	request, _ := http.NewRequest(http.MethodPost, server.URL+"/api/v1/search", strings.NewReader(`{"query":`))
	request.Header.Set("Authorization", "Bearer test-key")
	response, err = http.DefaultClient.Do(request)
	if err != nil {
		t.Fatalf("post: %v", err)
	}
	response.Body.Close()
	if response.StatusCode != http.StatusBadRequest {
		t.Fatalf("malformed status = %d", response.StatusCode)
	}

	extractRequest, _ := http.NewRequest(http.MethodPost, server.URL+"/api/v1/extract", strings.NewReader(`{"pages":[]}`))
	extractRequest.Header.Set("Authorization", "Bearer test-key")
	response, err = http.DefaultClient.Do(extractRequest)
	if err != nil {
		t.Fatalf("extract: %v", err)
	}
	response.Body.Close()
	if response.StatusCode != http.StatusBadRequest {
		t.Fatalf("empty pages status = %d", response.StatusCode)
	}

	kagi.SetStatus(http.StatusInternalServerError)
	request, _ = http.NewRequest(http.MethodPost, server.URL+"/api/v1/search", strings.NewReader(`{"query":"x"}`))
	request.Header.Set("Authorization", "Bearer test-key")
	response, err = http.DefaultClient.Do(request)
	if err != nil {
		t.Fatalf("post: %v", err)
	}
	response.Body.Close()
	if response.StatusCode != http.StatusInternalServerError {
		t.Fatalf("configured status = %d", response.StatusCode)
	}
}
