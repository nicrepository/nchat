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
