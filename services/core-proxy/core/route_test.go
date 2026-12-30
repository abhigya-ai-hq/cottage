package core

import "testing"

func TestRoutesCarryWireNamesAndPaths(t *testing.T) {
	cases := []struct {
		route Route
		name  string
		path  string
	}{
		{RouteChat, "chat", "/v1/chat/completions"},
		{RouteModels, "models", "/v1/models"},
		{RouteSpeech, "speech", "/v1/audio/speech"},
		{RouteWebSearch, "web_search", "/v1/tools/web/search"},
		{RouteWebOpen, "web_open", "/v1/tools/web/open"},
	}
	for _, testCase := range cases {
		if testCase.route.String() != testCase.name {
			t.Fatalf("%s String() = %q, want %q", testCase.route, testCase.route.String(), testCase.name)
		}
		if !testCase.route.valid() {
			t.Fatalf("%s is not valid", testCase.route)
		}
		if testCase.route.Path() != testCase.path {
			t.Fatalf("%s Path() = %q, want %q", testCase.route, testCase.route.Path(), testCase.path)
		}
		parsed, err := parseRoute(testCase.name)
		if err != nil || parsed != testCase.route {
			t.Fatalf("parseRoute(%q) = %q, %v", testCase.name, parsed, err)
		}
		fromPath, err := routeForPath(testCase.path)
		if err != nil || fromPath != testCase.route {
			t.Fatalf("routeForPath(%q) = %q, %v", testCase.path, fromPath, err)
		}
		if got := metricRoute(testCase.path); got != testCase.name {
			t.Fatalf("metricRoute(%q) = %q, want %q", testCase.path, got, testCase.name)
		}
	}
	for _, unknown := range []string{"websearch", "web-open", "responses", ""} {
		if _, err := parseRoute(unknown); err == nil {
			t.Fatalf("parseRoute(%q) must fail", unknown)
		}
	}
	for _, path := range []string{"/v1/tools/web/other", "/v1/tools/web/search/extra", "/v1/responses"} {
		if _, err := routeForPath(path); err == nil {
			t.Fatalf("routeForPath(%q) must fail", path)
		}
		if got := metricRoute(path); got != metricRouteOther {
			t.Fatalf("metricRoute(%q) = %q, want other", path, got)
		}
	}
	if Route("bogus").Path() != "" {
		t.Fatal("unknown route must have an empty path")
	}
}
