import type { Metadata,Viewport } from 'next';
import '@fontsource/dm-sans/400.css';
import '@fontsource/dm-sans/500.css';
import '@fontsource/dm-sans/700.css';
import '@fontsource/manrope/400.css';
import '@fontsource/manrope/600.css';
import '@fontsource/manrope/800.css';
import './globals.css';
export const metadata:Metadata={title:'ListenVault · Your listening, remembered',description:'Private listening history, transparent statistics, and a timeline that belongs to you.',manifest:'/manifest.webmanifest',appleWebApp:{capable:true,title:'ListenVault',statusBarStyle:'black-translucent'}};
export const viewport:Viewport={width:'device-width',initialScale:1,themeColor:'#111b1b'};
export default function Layout({children}:{children:React.ReactNode}) {return <html lang="en"><body>{children}</body></html>;}
