/// <reference types="vite/client" />

interface TelegramWebApp {
  ready: () => void
  expand: () => void
  initData?: string
  platform?: string
}

declare global {
  interface Window {
    Telegram?: {
      WebApp?: TelegramWebApp
    }
  }
}

export {}
