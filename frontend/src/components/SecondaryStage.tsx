import { type ReactNode, useLayoutEffect, useRef } from "react";
import { useEscapeLayer } from "../hooks/useKeymap";

export interface SecondaryContext {
  readonly baseUrl: string;
  readonly workspaceId: string | null;
  readonly onPickWorkspace: () => void;
}

export function PageHeading({ title }: { readonly title: string }) {
  const heading = useRef<HTMLHeadingElement>(null);
  useLayoutEffect(() => {
    heading.current?.focus();
  }, []);
  return (
    <h1 ref={heading} tabIndex={-1} className="text-lg font-semibold tracking-tight">
      {title}
    </h1>
  );
}

export function SecondaryStage(props: {
  readonly title: string;
  readonly description: string;
  readonly actions?: ReactNode;
  readonly children: ReactNode;
  readonly drawer?: ReactNode;
}) {
  return (
    <main className="settings-stage secondary-stage">
      <div className="secondary-scroll">
        <div className="mx-auto max-w-[980px]">
          <div className="settings-head">
            <div>
              <PageHeading title={props.title} />
              <p>{props.description}</p>
            </div>
            {props.actions}
          </div>
          {props.children}
        </div>
      </div>
      {props.drawer}
    </main>
  );
}

export function SecondaryDrawer(props: {
  readonly title: string;
  readonly onClose: () => void;
  readonly children: ReactNode;
}) {
  const root = useRef<HTMLElement>(null);
  const close = useRef<HTMLButtonElement>(null);
  useEscapeLayer(true, props.onClose, root);
  useLayoutEffect(() => {
    const origin = document.activeElement;
    close.current?.focus();
    return () => {
      if (origin instanceof HTMLElement) origin.focus();
    };
  }, []);
  return (
    <aside ref={root} className="secondary-drawer" aria-label={props.title}>
      <div className="settings-head">
        <strong>{props.title}</strong>
        <button type="button" ref={close} onClick={props.onClose}>
          收起 ×
        </button>
      </div>
      {props.children}
    </aside>
  );
}

export function ChooseWorkspace({ onPickWorkspace }: Pick<SecondaryContext, "onPickWorkspace">) {
  return (
    <div className="setting-row">
      请先选择工作区。
      <button type="button" onClick={onPickWorkspace}>
        打开工作区
      </button>
    </div>
  );
}

export function RequestStatus({
  request,
}: {
  readonly request: {
    readonly loading: boolean;
    readonly error: string;
    readonly reload: () => void;
  };
}) {
  if (request.loading) return <p role="status">正在读取…</p>;
  if (!request.error) return null;
  return (
    <div className="setting-row" role="alert">
      {request.error}
      <button type="button" onClick={request.reload}>
        重试
      </button>
    </div>
  );
}
