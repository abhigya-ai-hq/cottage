package core

import "errors"

// Route names one sealed proxy workload. The HTTP path of a request must match
// the route in its sealed envelope.
type Route string

const (
	// RouteChat is POST /v1/chat/completions.
	RouteChat Route = "chat"
	// RouteModels is POST /v1/models.
	RouteModels Route = "models"
	// RouteSpeech is POST /v1/audio/speech.
	RouteSpeech Route = "speech"
	// RouteWebSearch is POST /v1/tools/web/search.
	RouteWebSearch Route = "web_search"
	// RouteWebOpen is POST /v1/tools/web/open.
	RouteWebOpen Route = "web_open"
)

// String returns the wire name of the route.
func (r Route) String() string {
	return string(r)
}

// valid reports whether the route is one of the active sealed routes.
func (r Route) valid() bool {
	switch r {
	case RouteChat, RouteModels, RouteSpeech, RouteWebSearch, RouteWebOpen:
		return true
	default:
		return false
	}
}

// Path returns the HTTP path for the route. An unknown route returns the empty
// string.
func (r Route) Path() string {
	switch r {
	case RouteChat:
		return "/v1/chat/completions"
	case RouteModels:
		return "/v1/models"
	case RouteSpeech:
		return "/v1/audio/speech"
	case RouteWebSearch:
		return "/v1/tools/web/search"
	case RouteWebOpen:
		return "/v1/tools/web/open"
	default:
		return ""
	}
}

// routeForPath maps an HTTP path to its sealed route.
func routeForPath(path string) (Route, error) {
	switch path {
	case RouteChat.Path():
		return RouteChat, nil
	case RouteModels.Path():
		return RouteModels, nil
	case RouteSpeech.Path():
		return RouteSpeech, nil
	case RouteWebSearch.Path():
		return RouteWebSearch, nil
	case RouteWebOpen.Path():
		return RouteWebOpen, nil
	default:
		return "", errors.New("unknown sealed route path")
	}
}

// parseRoute validates a route name from a sealed envelope.
func parseRoute(value string) (Route, error) {
	route := Route(value)
	if !route.valid() {
		return "", errors.New("route is not supported")
	}
	return route, nil
}
