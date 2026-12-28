// The Go server of the request benchmark.
package main

import (
	"encoding/json"
	"io"
	"log"
	"math/rand/v2"
	"mime"
	"net/http"
	"os"
	"strconv"

	"github.com/go-playground/validator/v10"
)

var validate = validator.New()

// The fields are pointers because `required` refuses a zero value, and `false` is a valid one.
type data struct {
	Text *string  `json:"text" validate:"required"`
	Num  *float64 `json:"num" validate:"required"`
	Bool *bool    `json:"bool" validate:"required"`
}

type echoed struct {
	Params data `json:"params"`
	Query  data `json:"query"`
	Body   data `json:"body"`
}

func decode(lookup func(name string) (string, bool)) (data, error) {
	var d data
	if value, ok := lookup("text"); ok {
		d.Text = &value
	}
	if value, ok := lookup("num"); ok {
		num, err := strconv.ParseFloat(value, 64)
		if err != nil {
			return d, err
		}
		d.Num = &num
	}
	if value, ok := lookup("bool"); ok {
		boolean, err := strconv.ParseBool(value)
		if err != nil {
			return d, err
		}
		d.Bool = &boolean
	}
	return d, validate.Struct(d)
}

func writeJSON(w http.ResponseWriter, status int, value any) {
	body, err := json.Marshal(value)
	if err != nil {
		w.WriteHeader(http.StatusInternalServerError)
		return
	}
	w.Header().Set("content-type", "application/json")
	w.WriteHeader(status)
	_, _ = w.Write(body)
}

func requestID(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("x-request-id", strconv.FormatUint(rand.Uint64(), 36))
		next.ServeHTTP(w, r)
	})
}

func requireAPIKey(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Header.Get("x-api-key") != "benchmark" {
			writeJSON(w, http.StatusUnauthorized, map[string]string{"error": "Unauthorized"})
			return
		}
		next.ServeHTTP(w, r)
	})
}

func readBody(r *http.Request) (data, error) {
	var d data
	raw, err := io.ReadAll(r.Body)
	if err != nil {
		return d, err
	}
	if err := json.Unmarshal(raw, &d); err != nil {
		return d, err
	}
	return d, validate.Struct(d)
}

func badRequest(w http.ResponseWriter) {
	writeJSON(w, http.StatusBadRequest, map[string]string{"error": "Bad Request"})
}

func echo(w http.ResponseWriter, r *http.Request) {
	params, err := decode(func(name string) (string, bool) {
		return r.PathValue(name), true
	})
	if err != nil {
		badRequest(w)
		return
	}

	values := r.URL.Query()
	query, err := decode(func(name string) (string, bool) {
		return values.Get(name), values.Has(name)
	})
	if err != nil {
		badRequest(w)
		return
	}

	mediaType, _, err := mime.ParseMediaType(r.Header.Get("content-type"))
	if err != nil || mediaType != "application/json" {
		badRequest(w)
		return
	}
	body, err := readBody(r)
	if err != nil {
		badRequest(w)
		return
	}

	w.Header().Set("text", r.Header.Get("text"))
	w.Header().Set("num", r.Header.Get("num"))
	w.Header().Set("bool", r.Header.Get("bool"))
	writeJSON(w, http.StatusOK, echoed{Params: params, Query: query, Body: body})
}

func main() {
	mux := http.NewServeMux()
	mux.HandleFunc("GET /health", func(w http.ResponseWriter, _ *http.Request) {
		writeJSON(w, http.StatusOK, map[string]bool{"ok": true})
	})
	mux.Handle("POST /api/test/{text}/{num}/{bool}", requireAPIKey(http.HandlerFunc(echo)))

	port := os.Getenv("PORT")
	if port == "" {
		port = "3042"
	}
	log.Fatal(http.ListenAndServe("0.0.0.0:"+port, requestID(mux)))
}
