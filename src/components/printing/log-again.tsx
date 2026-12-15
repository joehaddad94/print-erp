"use client";

import { useActionState, useId, useRef } from "react";
import { Icon } from "@/components/shell/icons";
import { Button, Field, Input } from "@/components/ui";
import { cn } from "@/lib/cn";
import type { FormState } from "@/server/form";

/**
 * "Log again" (Joe, Dec 15): plates printed but never logged. Asks how many more times, then saves
 * that many finished copies of this print in one go.
 */
export function LogAgainButton({
  jobId,
  pieces,
  action,
}: {
  jobId: number;
  /** "4 × Betta floater": what one copy adds to stock. */
  pieces: string;
  action: (prev: FormState, fd: FormData) => Promise<FormState>;
}) {
  const ref = useRef<HTMLDialogElement>(null);
  const [state, formAction, pending] = useActionState(action, {});
  const id = `copies-${useId().replace(/[^a-zA-Z0-9_-]/g, "")}`;
  const error = state.fieldErrors?.copies;
  return (
    <>
      <Button variant="secondary" aria-haspopup="dialog" onClick={() => ref.current?.showModal()}>
        <Icon name="prints" size={15} />
        Log again
      </Button>
      <dialog
        ref={ref}
        aria-label={`Log print #${jobId} again`}
        className={cn(
          "m-auto w-11/12 max-w-sm rounded-lg border border-border bg-surface p-0 text-ink shadow-raised",
          "backdrop:bg-black/40",
        )}
        onClick={(e) => {
          if (e.target === ref.current) ref.current?.close();
        }}
      >
        <form action={formAction} className="flex flex-col gap-3 p-5">
          <h2 className="text-lg font-semibold">Log print #{jobId} again</h2>
          <p className="text-md text-ink-soft">
            For plates you printed but didn&rsquo;t log. Each one is saved as a finished print like this one: same
            filament, grams, time and cost, and {pieces} into stock.
          </p>
          <Field id={id} label="How many more times" error={error ?? state.error}>
            <Input
              id={id}
              name="copies"
              inputMode="numeric"
              autoComplete="off"
              defaultValue={state.values?.copies ?? "1"}
              invalid={!!(error ?? state.error)}
              className="max-w-32 tabular-nums"
              autoFocus
            />
          </Field>
          <div className="flex flex-col-reverse gap-2 pt-2 sm:flex-row sm:justify-end">
            <Button type="button" variant="secondary" onClick={() => ref.current?.close()}>
              Cancel
            </Button>
            <Button type="submit" pending={pending}>
              {pending ? "Saving…" : "Log them"}
            </Button>
          </div>
        </form>
      </dialog>
    </>
  );
}
