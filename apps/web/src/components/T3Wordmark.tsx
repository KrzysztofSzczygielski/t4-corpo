import type { SVGProps } from "react";

/** T4: the product's own mark. The component keeps its upstream name to ease merging. */
export function T3Wordmark(props: SVGProps<SVGSVGElement>) {
  return (
    <svg {...props} viewBox="0 0 94 57" xmlns="http://www.w3.org/2000/svg">
      <path d="M0 0H48V11H30.5V57H17.5V11H0Z" fill="currentColor" />
      <path
        fillRule="evenodd"
        d="M69 0H83L64 34H73V22H85V34H94V45H85V57H73V45H49V35Z"
        fill="currentColor"
      />
    </svg>
  );
}
