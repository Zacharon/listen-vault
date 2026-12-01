import type { MetadataRoute } from 'next';
export default function manifest():MetadataRoute.Manifest{return {name:'ListenVault',short_name:'ListenVault',description:'Your private listening archive',start_url:'/',display:'standalone',background_color:'#111b1b',theme_color:'#111b1b',icons:[{src:'/icon.svg',sizes:'any',type:'image/svg+xml',purpose:'any'}]};}
