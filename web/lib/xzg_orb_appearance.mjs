export function orbAppearanceCss(selector) {
    return `
${selector}{background:radial-gradient(circle at 32% 26%,rgba(255,255,255,.24),transparent 34%),
    radial-gradient(circle at 50% 58%,rgba(38,43,55,.98),rgba(16,18,24,.96) 72%);
  border:1px solid rgba(255,255,255,.24);box-shadow:0 8px 28px rgba(0,0,0,.48),inset 0 1px 3px rgba(255,255,255,.12);
  isolation:isolate;}
${selector}::before,${selector}::after{content:"";position:absolute;inset:-3px;border-radius:50%;
  pointer-events:none;z-index:-1;}
${selector}::before{padding:2px;inset:-2px;
  background:conic-gradient(from 0deg,#ff5ce5,#8d67ff,#42d9ff,#56f0b2,#ffe66d,#ff8b5c,#ff5ce5);
  -webkit-mask:linear-gradient(#000 0 0) content-box,linear-gradient(#000 0 0);
  -webkit-mask-composite:xor;mask-composite:exclude;
  filter:blur(.2px);animation:xzg-orb-rainbow 5s linear infinite;}
${selector}::after{inset:-8px;
  background:conic-gradient(from 40deg,rgba(255,92,229,.48),rgba(141,103,255,.35),rgba(66,217,255,.42),rgba(86,240,178,.34),rgba(255,230,109,.38),rgba(255,139,92,.42),rgba(255,92,229,.48));
  filter:blur(11px);opacity:.48;animation:xzg-orb-aura 3.2s ease-in-out infinite alternate;}
@keyframes xzg-orb-rainbow{to{transform:rotate(360deg);}}
@keyframes xzg-orb-aura{from{opacity:.30;transform:scale(.96) rotate(0deg)}to{opacity:.64;transform:scale(1.06) rotate(18deg)}}
${selector}.xzg-anim-off::before,${selector}.xzg-anim-off::after{display:none;}
${selector}.xzg-anim-pulse::before{background:conic-gradient(#6b7cff,#62d9ff,#b36cff,#ff79b7,#6b7cff);animation:xzg-orb-rainbow 3.8s linear infinite;}
${selector}.xzg-anim-pulse::after{background:radial-gradient(circle,#a779ff55,transparent 68%);animation:xzg-orb-aura 1.7s ease-in-out infinite alternate;}
${selector}.xzg-anim-scan::before{inset:-3px;padding:2px;background:conic-gradient(from 0deg,transparent 0 72%,#60eaff 82%,#a87cff 91%,transparent 100%);animation:xzg-orb-rainbow 2.1s linear infinite;}
${selector}.xzg-anim-scan::after{inset:-9px;background:conic-gradient(from 0deg,transparent 0 70%,#56dcff70 84%,#a568ff44 95%,transparent 100%);animation:xzg-orb-rainbow 2.1s linear infinite;filter:blur(8px);}
${selector}.xzg-anim-ripple::before{inset:-3px;padding:2px;background:conic-gradient(#52dfff,#8972ff,#ff66bd,#52dfff);animation:xzg-orb-rainbow 7s linear infinite;}
${selector}.xzg-anim-ripple::after{inset:-5px;background:transparent;border:2px solid rgba(109,206,255,.58);animation:xzg-orb-ripple 2s ease-out infinite;filter:none;}
${selector}.xzg-anim-blackhole{background:radial-gradient(circle at 50% 58%,rgba(18,20,29,.98),rgba(5,6,12,.98) 72%);}
${selector}.xzg-anim-blackhole::before{inset:-2px;padding:2px;background:conic-gradient(from 0deg,#110b22,#f0a54e,#fff0bd,#783dca,#1b4a80,#f5a94e,#110b22);animation:xzg-orb-rainbow 3.8s linear infinite;}
${selector}.xzg-anim-blackhole::after{display:none;}
@keyframes xzg-orb-ripple{0%{transform:scale(.92);opacity:.65}100%{transform:scale(1.34);opacity:0}}
@media(prefers-reduced-motion:reduce){${selector}::before,${selector}::after{animation:none!important}}
`;
}
