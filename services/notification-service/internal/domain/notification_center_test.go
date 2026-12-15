package domain

import "testing"

func TestNormalizeNotificationListLimit(t *testing.T) {
	cases := []struct {
		name string
		in   int
		want int
	}{
		{name: "negative", in: -5, want: DefaultNotificationListLimit},
		{name: "zero", in: 0, want: DefaultNotificationListLimit},
		{name: "within bounds", in: 25, want: 25},
		{name: "at max", in: MaxNotificationListLimit, want: MaxNotificationListLimit},
		{name: "above max", in: 500, want: MaxNotificationListLimit},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			if got := NormalizeNotificationListLimit(tc.in); got != tc.want {
				t.Fatalf("NormalizeNotificationListLimit(%d) = %d, want %d", tc.in, got, tc.want)
			}
		})
	}
}

func TestSanitizeNotificationPreview(t *testing.T) {
	cases := []struct {
		name string
		raw  string
		max  int
		want string
	}{
		{name: "empty", raw: "", max: 180, want: ""},
		{name: "zero bound", raw: "hello", max: 0, want: ""},
		{
			name: "resolves mention tokens and unescapes label",
			raw:  "Olá @[Ana \\[TI\\]](mention:user:11111111-1111-4111-8111-111111111111) veja #\\[geral\\](x) @[todos](mention:all:00000000-0000-0000-0000-000000000000)",
			max:  180,
			want: "Olá @Ana [TI] veja #\\[geral\\](x) @todos",
		},
		{
			name: "collapses newlines and strips bidi control chars",
			raw:  "  linha 1\n\n\tlinha\u202e 2  ",
			max:  180,
			want: "linha 1 linha 2",
		},
		{
			name: "truncates cleanly on rune boundary",
			raw:  "Mensagem bem longa com acentuação",
			max:  12,
			want: "Mensagem be…",
		},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			if got := SanitizeNotificationPreview(tc.raw, tc.max); got != tc.want {
				t.Fatalf("SanitizeNotificationPreview(%q, %d) = %q, want %q", tc.raw, tc.max, got, tc.want)
			}
		})
	}
}
