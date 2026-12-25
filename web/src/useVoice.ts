import { useRef, useState } from "react";

/** Speech in and out with the browser's own engines. Genie only talks back to people who talked to it. */
export function useVoice(onHeard: (text: string) => void) {
  const Recognition = (window as any).SpeechRecognition ?? (window as any).webkitSpeechRecognition;
  const [listening, setListening] = useState(false);
  const active = useRef<any>(null);
  const usedVoice = useRef(false);

  function toggle() {
    if (listening) return active.current?.stop();
    speechSynthesis.cancel();
    const r = new Recognition();
    r.lang = "en-IN"; // Indian English copes well with Hinglish
    r.onresult = (e: any) => { usedVoice.current = true; onHeard(e.results[0][0].transcript); };
    r.onend = r.onerror = () => setListening(false);
    active.current = r;
    r.start();
    setListening(true);
  }
  function speak(text: string) {
    if (!usedVoice.current || !text) return;
    usedVoice.current = false;
    const u = new SpeechSynthesisUtterance(text.replace(/\*\*/g, "").replace(/₹(\d+)/g, "$1 rupees").replace(/×/g, ""));
    u.lang = "en-IN";
    speechSynthesis.speak(u);
  }
  return { supported: !!Recognition, listening, toggle, speak };
}
