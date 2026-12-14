import * as SliderPrimitive from "@radix-ui/react-slider";
import { forwardRef } from "react";
import { cn } from "./cn";

/**
 * Range slider. Thumbs are rendered per value so the same primitive serves the
 * dual-thumb bulk trim (beginning/ending removal) and any future single value.
 */
export const Slider = forwardRef<
  HTMLSpanElement,
  React.ComponentPropsWithoutRef<typeof SliderPrimitive.Root> & {
    /** Optional human-readable value text for each thumb. */
    thumbAriaText?: (index: number, value: number) => string;
    thumbAriaLabel?: (index: number) => string;
    /** Reports which thumb the user grabbed so a commit can target it. */
    onThumbActivate?: (index: number) => void;
  }
>(
  function Slider({ className, value, defaultValue, thumbAriaText, thumbAriaLabel, onThumbActivate, ...props }, ref) {
    const thumbs: number[] = value ?? defaultValue ?? [0];
    return (
      <SliderPrimitive.Root
        ref={ref}
        className={cn("ui-slider", className)}
        {...props}
        {...(value !== undefined ? { value } : {})}
        {...(defaultValue !== undefined ? { defaultValue } : {})}
      >
        <SliderPrimitive.Track className="ui-slider-track">
          <SliderPrimitive.Range className="ui-slider-range" />
        </SliderPrimitive.Track>
        {thumbs.map((_, index) => (
          <SliderPrimitive.Thumb
            key={index}
            className="ui-slider-thumb"
            aria-label={thumbAriaLabel?.(index) ?? (index === 0 ? "Beginning removal handle" : "Ending removal handle")}
            aria-valuetext={thumbAriaText?.(index, thumbs[index] ?? 0)}
            onPointerDown={() => onThumbActivate?.(index)}
            onKeyDown={() => onThumbActivate?.(index)}
            onFocus={() => onThumbActivate?.(index)}
          />
        ))}
      </SliderPrimitive.Root>
    );
  },
);
