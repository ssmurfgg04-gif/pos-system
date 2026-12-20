package escpos

import (
	"strings"
	"unicode"

	"golang.org/x/text/unicode/norm"
)

// asciiSwaps covers the characters shop and product names really carry:
// phone keyboards type curly quotes and dashes, and the receipt itself
// used "…" when it shortened a long name.
var asciiSwaps = map[rune]string{
	'\u2018': "'", '\u2019': "'", '\u201A': "'", '\u201B': "'", '\u2032': "'",
	'\u201C': `"`, '\u201D': `"`, '\u201E': `"`, '\u2033': `"`, '\u00AB': `"`, '\u00BB': `"`,
	'\u2010': "-", '\u2011': "-", '\u2012': "-", '\u2013': "-", '\u2014': "-", '\u2015': "-", '\u2212': "-",
	'\u2026': "...", '\u00A0': " ", '\u2007': " ", '\u202F': " ", '\u2009': " ", '\u200A': " ",
	'\u2022': "*", '\u00B7': ".", '\u00D7': "x", '\u00F7': "/",
	'\u00DF': "ss", '\u00C6': "AE", '\u00E6': "ae", '\u0152': "OE", '\u0153': "oe",
	'\u00D8': "O", '\u00F8': "o", '\u0141': "L", '\u0142': "l", '\u0110': "D", '\u0111': "d",
	'\u20AC': "EUR", '\u00A3': "GBP", '\u00A5': "JPY", '\u20A6': "NGN", '\u20B9': "INR",
	'\u00B0': "deg", '\u00BD': "1/2", '\u00BC': "1/4", '\u00BE': "3/4", '\u00AE': "(R)", '\u00A9': "(C)", '\u2122': "TM",
	'\u2713': "v", '\u2714': "v", '\u00B2': "2", '\u00B3': "3",
}

// ToASCII turns text into characters every receipt printer prints the
// same way: accents are dropped (Café → Cafe), common symbols are spelled
// out, invisible marks and emoji are removed, anything else becomes "?".
// ASCII input comes back unchanged.
func ToASCII(s string) string {
	ascii := true
	for i := 0; i < len(s); i++ {
		if s[i] >= 0x80 {
			ascii = false
			break
		}
	}
	if ascii {
		return s
	}
	var b strings.Builder
	b.Grow(len(s))
	for _, r := range norm.NFD.String(s) {
		switch {
		case r < 0x80:
			b.WriteRune(r)
		case asciiSwaps[r] != "":
			b.WriteString(asciiSwaps[r])
		case unicode.Is(unicode.Mn, r): // accents split off by NFD
		case unicode.Is(unicode.Cf, r), r == '\uFE0F', r == '\uFE0E': // zero-width joiners, variation selectors
		case r >= 0x1F000 || (r >= 0x2600 && r <= 0x27BF) || (r >= 0x1F1E6 && r <= 0x1F1FF):
			// emoji and pictographs: nothing printable to swap in
		default:
			if unicode.IsSpace(r) {
				b.WriteByte(' ')
			} else {
				b.WriteByte('?')
			}
		}
	}
	return b.String()
}
