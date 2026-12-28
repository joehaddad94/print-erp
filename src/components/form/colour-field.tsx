"use client";

import type { ReactNode } from "react";
import { Field, Input } from "@/components/ui";
import { swatch } from "@/lib/filament";
import { useFieldState } from "./action-form";
import { useFieldId } from "./fields";

/** Dot of the colour, when its name says one ("Black + Red" shows red, the last word). */
export function ColourDot({ colour }: { colour: string | null | undefined }) {
  const c = swatch(colour);
  return (
    <span
      aria-hidden="true"
      className="inline-block size-3 shrink-0 rounded-full border border-border-strong"
      style={c ? { background: c } : undefined}
    />
  );
}

type Props = {
  name: string;
  label: string;
  hint?: ReactNode;
  /** Colours to offer (typed ones are kept too): the product's colours or the filaments'. */
  suggestions: string[];
  placeholder?: string;
  /** Controlled (Start print: follows the filament until changed). Left out = the form's value. */
  value?: string;
  onChange?: (v: string) => void;
};

/**
 * Colour of a product's pieces (Dec 28): free text with the known colours offered, so "Black"
 * and "black" end up in the same stock. Empty means no colour (or any colour on an order).
 */
export function ColourField({ name, label, hint, suggestions, placeholder, value, onChange }: Props) {
  const { defaultValue, error, version } = useFieldState(name);
  const id = useFieldId(name);
  const listId = `${id}-colours`;
  const seen = new Set<string>();
  const options = suggestions.filter((s) => s && !seen.has(s.toLowerCase()) && seen.add(s.toLowerCase()));
  return (
    <Field id={id} label={label} hint={hint} error={error}>
      <Input
        key={value === undefined ? version : undefined}
        id={id}
        name={name}
        list={options.length ? listId : undefined}
        autoComplete="off"
        maxLength={60}
        placeholder={placeholder}
        invalid={!!error}
        {...(value === undefined ? { defaultValue } : { value, onChange: (e) => onChange?.(e.target.value) })}
      />
      {options.length ? (
        <datalist id={listId}>
          {options.map((o) => (
            <option key={o} value={o} />
          ))}
        </datalist>
      ) : null}
    </Field>
  );
}
