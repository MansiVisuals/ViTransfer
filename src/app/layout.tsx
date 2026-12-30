import type { Metadata } from "next";
import { cache } from "react";
import { Inter } from "next/font/google";
import "./globals.css";
import { AccentColorProvider } from "@/components/AccentColorProvider";
import { ServiceWorkerProvider } from "@/components/ServiceWorkerProvider";
import { StorageConfigProvider, type StorageProvider } from "@/components/StorageConfigProvider";
import { NextIntlClientProvider } from "next-intl";
import { getLocale, getMessages } from "next-intl/server";
import { headers } from "next/headers";
import { prisma } from "@/lib/db";
import { ACCENT_COLORS } from "@/lib/accent-colors";

const inter = Inter({ subsets: ["latin"] });

// Force Node.js runtime across the app to allow use of Node APIs (e.g., crypto).
export const runtime = 'nodejs';

// Prevent caching to ensure fresh appearance settings on every request
export const dynamic = 'force-dynamic';

// One query per request, shared by generateMetadata and the layout
const getBranding = cache(async () => {
  try {
    const settings = await prisma.settings.findUnique({
      where: { id: 'default' },
      select: { defaultTheme: true, accentColor: true, brandingLogoPath: true, brandingFaviconPath: true },
    })
    return {
      defaultTheme: settings?.defaultTheme || 'auto',
      accentColor: settings?.accentColor || 'blue',
      hasCustomLogo: Boolean(settings?.brandingLogoPath),
      customFavicon: settings?.brandingFaviconPath || null,
    }
  } catch {
    return { defaultTheme: 'auto', accentColor: 'blue', hasCustomLogo: false, customFavicon: null }
  }
})

// Values interpolated into the inline script: "<" is escaped so no value can close the script element
function inlineJson(value: unknown): string {
  return JSON.stringify(value).replace(/</g, '\\u003c')
}

const ACCENT_SHADES = Object.fromEntries(
  Object.entries(ACCENT_COLORS).map(([key, color]) => [key, { light: color.light, dark: color.dark }])
)

export async function generateMetadata(): Promise<Metadata> {
  // Resolve the admin's custom favicon (if any). When set, it overrides all
  // built-in icon entries so the browser uses the operator's branding.
  // When not set, fall back to the built-in /brand/icon.svg endpoints.
  const { customFavicon } = await getBranding()

  const icons: Metadata['icons'] = customFavicon
    ? {
        icon: [{ url: customFavicon }],
        apple: [{ url: customFavicon }],
        shortcut: customFavicon,
      }
    : {
        icon: [
          { url: '/brand/icon.svg', type: 'image/svg+xml' },
          { url: '/brand/icon-192.svg', type: 'image/svg+xml', sizes: '192x192' },
          { url: '/brand/icon-512.svg', type: 'image/svg+xml', sizes: '512x512' },
        ],
        apple: [
          { url: '/brand/icon-192.svg', sizes: '192x192', type: 'image/svg+xml' },
        ],
        shortcut: '/brand/icon.svg',
      }

  return {
    title: "ViTransfer",
    description: "Professional video review and approval platform",
    manifest: '/manifest.json',
    icons,
    robots: { index: false, follow: false },
    appleWebApp: {
      capable: true,
      statusBarStyle: 'black-translucent',
      title: 'ViTransfer',
    },
  }
}

export const viewport = {
  width: 'device-width',
  initialScale: 1,
  maximumScale: 5,
  themeColor: '#0a0a0a',
}

export default async function RootLayout({
  children,
}: Readonly<{
  children: React.ReactNode;
}>) {
  // Fetch admin appearance settings, locale, and nonce server-side
  const appearance = await getBranding()
  const locale = await getLocale()
  const messages = await getMessages()
  const headersList = await headers()
  const nonce = headersList.get('x-nonce') || ''
  const storageProvider = (process.env.STORAGE_PROVIDER === 's3' ? 's3' : 'local') as StorageProvider

  return (
    <html lang={locale} suppressHydrationWarning>
      <head>
        <script
          nonce={nonce}
          dangerouslySetInnerHTML={{
            __html: `window.__STORAGE_PROVIDER__=${inlineJson(storageProvider)};(function() {
                try {
                  var serverDefaultTheme = ${inlineJson(appearance.defaultTheme)};
                  var serverAccentColor = ${inlineJson(appearance.accentColor)};

                  // Apply theme
                  var userTheme = localStorage.getItem('theme');
                  var isDark = false;
                  if (userTheme === 'dark') {
                    document.documentElement.classList.add('dark');
                    isDark = true;
                  } else if (userTheme === 'light') {
                    document.documentElement.classList.remove('dark');
                  } else {
                    // No user preference - use the admin default
                    var adminDefault = serverDefaultTheme;
                    if (adminDefault === 'dark') {
                      document.documentElement.classList.add('dark');
                      isDark = true;
                    } else if (adminDefault === 'light') {
                      document.documentElement.classList.remove('dark');
                    } else {
                      // Admin default is 'auto' - use system preference
                      if (window.matchMedia('(prefers-color-scheme: dark)').matches) {
                        document.documentElement.classList.add('dark');
                        isDark = true;
                      }
                    }
                  }

                  // Apply accent color
                  var accentColors = ${inlineJson(ACCENT_SHADES)};
                  var accentKey = serverAccentColor;
                  if (accentKey && accentColors[accentKey]) {
                    var color = accentColors[accentKey];
                    var hsl = isDark ? color.dark : color.light;
                    var parts = hsl.split(' ');
                    var h = parts[0], s = parts[1];
                    document.documentElement.style.setProperty('--primary', hsl);
                    document.documentElement.style.setProperty('--ring', hsl);
                    document.documentElement.style.setProperty('--accent-foreground', hsl);
                    document.documentElement.style.setProperty('--primary-visible', isDark ? h + ' ' + s + ' 20%' : h + ' ' + s + ' 95%');
                  }
                } catch (e) {}
              })();
            `,
          }}
        />
      </head>
      <body className={`${inter.className} flex flex-col min-h-dvh overflow-x-hidden`}>
        <NextIntlClientProvider messages={messages}>
          <StorageConfigProvider provider={storageProvider}>
            <AccentColorProvider
              accentColor={appearance.accentColor}
              defaultTheme={appearance.defaultTheme}
              hasCustomLogo={appearance.hasCustomLogo}
            >
              <ServiceWorkerProvider />
              <main className="flex-1 min-h-0 flex flex-col">{children}</main>
            </AccentColorProvider>
          </StorageConfigProvider>
        </NextIntlClientProvider>
      </body>
    </html>
  );
}
