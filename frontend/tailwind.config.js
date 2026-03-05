/** @type {import('tailwindcss').Config} */
export default {
  content: [
    "./index.html",
    "./src/**/*.{js,ts,jsx,tsx}",
  ],
  theme: {
    extend: {
      colors: {
        primary: {
          50: '#f0fdf4',
          100: '#dcfce7',
          200: '#bbf7d0',
          300: '#86efac',
          400: '#4ade80',
          500: '#22c55e',
          600: '#16a34a',
          700: '#15803d',
          800: '#166534',
          900: '#14532d',
        },
        dark: {
          100: '#1e1e2d',
          200: '#1a1a27',
          300: '#151521',
          400: '#12121a',
          500: '#0d0d14',
          600: '#0a0a10',
        },
        // ✅ Theme-aware colors using CSS variables
        mt5: {
          bg: 'var(--mt5-bg)',
          panel: 'var(--mt5-panel)',
          panel2: 'var(--mt5-panel2)',
          border: 'var(--mt5-border)',
          text: 'var(--mt5-text)',
          muted: 'var(--mt5-muted)',
          blue: 'var(--mt5-blue)',
          green: 'var(--mt5-green)',
          red: 'var(--mt5-red)',
          yellow: 'var(--mt5-yellow)',
        },
      },
    },
  },
  plugins: [],
}