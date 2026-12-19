import { useEffect, useRef } from 'react';

export function usePolling(callback, interval = 3000, active = true) {
  const saved = useRef(callback);
  useEffect(() => {
    saved.current = callback;
  }, [callback]);
  useEffect(() => {
    if (!active) return undefined;
    saved.current();
    const timer = setInterval(() => saved.current(), interval);
    return () => clearInterval(timer);
  }, [interval, active]);
}
