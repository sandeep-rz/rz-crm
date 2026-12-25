import type { MetadataRoute } from 'next';

export default function manifest(): MetadataRoute.Manifest {
  return {
    id: '/',
    name: 'RZ-CRM',
    short_name: 'RZ-CRM',
    description: 'Rukiye Zara CRM for WhatsApp.',
    start_url: '/dashboard',
    scope: '/',
    display: 'standalone',
    background_color: '#fafbfb',
    theme_color: '#145C54',
    icons: [
      {
        src: '/pwa/icon-192.png',
        sizes: '192x192',
        type: 'image/png',
        purpose: 'any',
      },
      {
        src: '/pwa/icon-512.png',
        sizes: '512x512',
        type: 'image/png',
        purpose: 'any',
      },
      {
        src: '/pwa/maskable-512.png',
        sizes: '512x512',
        type: 'image/png',
        purpose: 'maskable',
      },
    ],
  };
}
