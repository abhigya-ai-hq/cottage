/** @type {import('tailwindcss').Config} */
module.exports = {
  content: [
    "./pages/**/*.{ts,tsx}",
    "./components/**/*.{ts,tsx}",
    "./app/**/*.{ts,tsx}",
    "./src/**/*.{ts,tsx}",
    "./.storybook/**/*.{ts,tsx}"
  ],
  darkMode: "class",
  // Touch has no hover, so a `hover:` style left behind by a tap is a stuck
  // state, not a hint. Gate the variant on a pointer that can actually hover.
  future: {
    hoverOnlyWhenSupported: true
  },
  prefix: "",
  theme: {
    container: {
      center: true,
      padding: "2rem",
      screens: {
        "2xl": "1400px"
      }
    },
    extend: {
      screens: {
        "landscape-short": { raw: "(orientation: landscape) and (max-height: 500px)" },
        // A phone on its side, not a short desktop window. The chrome rules
        // below are gated on touch for the same reason `useIsCompactLayout` is:
        // losing 320px of height is a phone's keyboard problem, not a
        // desktop's. The older `landscape-short` still tightens spacing for
        // any short window, because that costs a mouse user nothing.
        "landscape-phone": {
          raw: "(orientation: landscape) and (max-height: 500px) and (pointer: coarse)"
        },
        // The width where the transcript gains its 64px margin and the reading
        // column narrows to 640px. Named so layout uses `m1-wide:` instead of an
        // arbitrary `[@media(min-width:1200px)]` variant.
        "m1-wide": "1200px",
        // Smallest phone width where the device actions can share one row.
        // Named instead of `min-[360px]:` because the build's Tailwind setup
        // does not emit arbitrary min-width variants.
        "m1-compact": "360px",
        // The connector grid: two tiles from 700px, three from 1100px.
        "m1-grid": "700px",
        "m1-grid-wide": "1100px"
      },
      fontFamily: {
        sans: ["var(--app-font-family)"],
        display: ["var(--app-font-family)", "sans-serif"],
        displayWide: ["var(--app-font-family)", "sans-serif"],
        // The product's speaking voice: wordmark, start sheet, page titles.
        m1: ["var(--m1-font-serif)"]
      },
      fontSize: {
        // Six UI steps. Nothing else exists for interface text.
        "m1-2xs": ["0.6875rem", { lineHeight: "1rem", letterSpacing: "0.09em" }], // 11
        "m1-xs": ["0.8125rem", { lineHeight: "1.25rem" }], // 13
        "m1-sm": ["0.8125rem", { lineHeight: "1.25rem" }], // 13
        "m1-body": ["0.9375rem", { lineHeight: "1.5rem" }], // 15
        "m1-title": ["1.0625rem", { lineHeight: "1.375rem", letterSpacing: "-0.01em" }], // 17
        "m1-heading": ["1.375rem", { lineHeight: "1.75rem", letterSpacing: "-0.015em" }], // 22
        "m1-display": ["1.875rem", { lineHeight: "2.25rem", letterSpacing: "-0.025em" }], // 30
        // Scoped roles. One component each, declared rather than arbitrary.
        "m1-hero": ["2.25rem", { lineHeight: "1.15", letterSpacing: "-0.025em" }], // 36, empty state
        "m1-hero-lg": ["2.75rem", { lineHeight: "1.08", letterSpacing: "-0.025em" }], // 44, empty state
        "m1-code": ["1.625rem", { lineHeight: "1.875rem", letterSpacing: "0.18em" }], // 26, recovery key
        "m1-brand": ["1.5rem", { lineHeight: "1.5rem" }], // 24, wordmark
        "m1-brand-lg": ["1.875rem", { lineHeight: "1.875rem" }] // 30, wordmark
      },
      colors: {
        border: "hsl(var(--border))",
        input: "hsl(var(--input))",
        ring: "hsl(var(--ring))",
        background: "hsl(var(--background))",
        foreground: "hsl(var(--foreground))",
        primary: {
          DEFAULT: "hsl(var(--primary))",
          foreground: "hsl(var(--primary-foreground))"
        },
        secondary: {
          DEFAULT: "hsl(var(--secondary))",
          foreground: "hsl(var(--secondary-foreground))"
        },
        destructive: {
          DEFAULT: "hsl(var(--destructive))",
          foreground: "hsl(var(--destructive-foreground))",
          onFilled: "hsl(var(--destructive-on-filled))",
          // Text-only error color with >=4.5:1 contrast on the light and dark cards.
          text: "hsl(var(--destructive-text))"
        },
        muted: {
          DEFAULT: "hsl(var(--muted))",
          foreground: "hsl(var(--muted-foreground))"
        },
        // Body-text muted that keeps >=4.5:1 on the auth canvas and sidebar.
        "muted-strong": "hsl(var(--muted-strong))",
        accent: {
          DEFAULT: "hsl(var(--accent))",
          foreground: "hsl(var(--accent-foreground))"
        },
        popover: {
          DEFAULT: "hsl(var(--popover))",
          foreground: "hsl(var(--popover-foreground))"
        },
        card: {
          DEFAULT: "hsl(var(--card))",
          foreground: "hsl(var(--card-foreground))"
        },
        cottage: {
          primary: {
            DEFAULT: "hsl(var(--cottage-primary))",
            // Coral for body text (>=4.5:1 on light surfaces); fills keep DEFAULT.
            text: "hsl(var(--cottage-primary-text))",
            on: "hsl(var(--cottage-on-primary))",
            container: "hsl(var(--cottage-primary-container))",
            strong: "hsl(var(--cottage-primary-strong))"
          },
          secondary: {
            DEFAULT: "hsl(var(--cottage-secondary))",
            on: "hsl(var(--cottage-on-secondary))",
            container: "hsl(var(--cottage-secondary-container))",
            700: "hsl(var(--cottage-secondary-700))"
          },
          tertiary: {
            DEFAULT: "hsl(var(--cottage-tertiary))",
            on: "hsl(var(--cottage-on-tertiary))",
            container: "hsl(var(--cottage-tertiary-container))"
          },
          success: "hsl(var(--cottage-success))",
          warning: "hsl(var(--cottage-warning))",
          onWarning: "hsl(var(--cottage-on-warning))",
          error: "hsl(var(--cottage-error))",
          info: "hsl(var(--cottage-info))",
          surface: {
            DEFAULT: "hsl(var(--cottage-surface))",
            dim: "hsl(var(--cottage-surface-dim))"
          }
        },
        marketingNav: {
          bg: "hsl(var(--marketing-nav-bg))",
          fg: "hsl(var(--marketing-nav-fg))"
        },
        /* M1 — Paper & Signal. Resolved only inside [data-m1-app]. */
        m1: {
          canvas: "hsl(var(--m1-canvas))",
          rail: "hsl(var(--m1-rail))",
          surface: "hsl(var(--m1-surface))",
          "surface-2": "hsl(var(--m1-surface-2))",
          user: "hsl(var(--m1-user))",
          "rail-hover": "hsl(var(--m1-rail-hover))",
          ink: "hsl(var(--m1-ink))",
          "ink-2": "hsl(var(--m1-ink-2))",
          "ink-3": "hsl(var(--m1-ink-3))",
          "ink-4": "hsl(var(--m1-ink-4))",
          line: "hsl(var(--m1-line))",
          "line-strong": "hsl(var(--m1-line-strong))",
          signal: "hsl(var(--m1-signal))",
          "signal-hover": "hsl(var(--m1-signal-hover))",
          "signal-soft": "hsl(var(--m1-signal-soft))",
          "signal-text": "hsl(var(--m1-signal-text))",
          "on-signal": "hsl(var(--m1-on-signal))",
          coral: "hsl(var(--m1-coral))",
          verify: "hsl(var(--m1-verify))",
          "verify-soft": "hsl(var(--m1-verify-soft))",
          "auth-panel": "hsl(var(--m1-auth-panel))",
          "auth-ink": "hsl(var(--m1-auth-ink))",
          success: "hsl(var(--m1-success))",
          "success-soft": "hsl(var(--m1-success-soft))",
          danger: "hsl(var(--m1-danger))",
          "danger-hover": "hsl(var(--m1-danger-hover))",
          "danger-soft": "hsl(var(--m1-danger-soft))",
          "on-danger": "hsl(var(--m1-on-danger))",
          warning: "hsl(var(--m1-warning))",
          selection: "hsl(var(--m1-selection))",
          disabled: "hsl(var(--m1-disabled))",
          "disabled-ink": "hsl(var(--m1-disabled-ink))"
        },
        /* Matches design neutral swatches (#FAFAFA … #0A0A0A); see index.css */
        neutral: {
          50: "hsl(var(--neutral-50) / <alpha-value>)",
          100: "hsl(var(--neutral-100) / <alpha-value>)",
          200: "hsl(var(--neutral-200) / <alpha-value>)",
          300: "hsl(var(--neutral-300) / <alpha-value>)",
          400: "hsl(var(--neutral-400) / <alpha-value>)",
          500: "hsl(var(--neutral-500) / <alpha-value>)",
          600: "hsl(var(--neutral-600) / <alpha-value>)",
          700: "hsl(var(--neutral-700) / <alpha-value>)",
          800: "hsl(var(--neutral-800) / <alpha-value>)",
          900: "hsl(var(--neutral-900) / <alpha-value>)",
          950: "hsl(var(--neutral-950) / <alpha-value>)"
        }
      },
      borderRadius: {
        // Legacy defaults stay derived from --radius. The M1 scale is separate
        // so that normalising it cannot restyle the legacy app.
        lg: "var(--radius)",
        md: "calc(var(--radius) - 2px)",
        sm: "calc(var(--radius) - 4px)",
        // Three values only: control (9), panel (14), dialog/composer (18),
        // pill (999).
        "m1-xs": "0.5625rem",
        "m1-sm": "0.5625rem",
        "m1-md": "0.875rem",
        "m1-lg": "0.875rem",
        "m1-2xl": "1.125rem",
        "m1-bubble": "1.125rem"
      },
      boxShadow: {
        "m1-pop": "var(--m1-shadow-pop)",
        "m1-dialog": "var(--m1-shadow-dialog)",
        "m1-composer": "var(--m1-shadow-composer)"
      },
      transitionTimingFunction: {
        "m1-out": "cubic-bezier(0.23, 1, 0.32, 1)",
        "m1-drawer": "cubic-bezier(0.32, 0.72, 0, 1)"
      },
      transitionDuration: {
        120: "120ms",
        180: "180ms",
        260: "260ms"
      },
      keyframes: {
        "accordion-down": {
          from: { height: "0" },
          to: { height: "var(--radix-accordion-content-height)" }
        },
        "accordion-up": {
          from: { height: "var(--radix-accordion-content-height)" },
          to: { height: "0" }
        },
        shimmer: {
          "100%": {
            transform: "translateX(100%)"
          }
        }
      },
      animation: {
        "accordion-down": "accordion-down 0.2s ease-out",
        "accordion-up": "accordion-up 0.2s ease-out",
        shimmer: "shimmer 2s linear infinite"
      }
    }
  },
  plugins: [require("tailwindcss-animate")]
};
