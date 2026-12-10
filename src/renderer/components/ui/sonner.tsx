import { CircleCheckIcon, InfoIcon, LoaderCircleIcon, OctagonXIcon, TriangleExclamationPointIcon } from 'lucide-react';
import { useEffect, useState } from 'react';
import { Toaster as Sonner, type ToasterProps } from 'sonner';

function useThemeMode(): 'dark' | 'light' {
  const [mode, setMode] = useState<'dark' | 'light'>(() =>
    typeof document !== 'undefined' && document.documentElement.classList.contains('dark') ? 'dark' : 'light',
  );
  useEffect(() => {
    const root = document.documentElement;
    const obs = new MutationObserver(() => {
      setMode(root.classList.contains('dark') ? 'dark' : 'light');
    });
    obs.observe(root, { attributes: true, attributeFilter: ['class'] });
    return () => obs.disconnect();
  }, []);
  return mode;
}

const Toaster = ({ ...props }: ToasterProps) => {
  const theme = useThemeMode();

  return (
    <Sonner
      theme={theme}
      className="toaster group"
      icons={{
        success: <CircleCheckIcon className="size-4" />,
        info: <InfoIcon className="size-4" />,
        warning: <TriangleExclamationPointIcon className="size-4" />,
        error: <OctagonXIcon className="size-4" />,
        loading: <LoaderCircleIcon className="size-4 animate-spin" />,
      }}
      style={
        {
          // These map to the project's Tailwind v4 `@theme` tokens, which are
          // named `--color-*` (e.g. `--color-popover: rgb(var(--cs-bg-2))`).
          // The bare `--popover`/`--border`/`--radius` names don't exist, which
          // left the toast background transparent.
          '--normal-bg': 'var(--color-popover)',
          '--normal-text': 'var(--color-popover-foreground)',
          '--normal-border': 'var(--color-border)',
          '--border-radius': '0.375rem',
        } as React.CSSProperties
      }
      {...props}
    />
  );
};

export { Toaster };
