/**
 * Renders the vector annotation SVG overlay in natural image coordinates so on-screen previews
 * and composited PNG exports share identical geometry and styling.
 */
import type { RefObject } from "react";
import {
  computeAnnotationBounds,
  type ImageAnnotation,
  type NaturalImageSize,
} from "./annotationGeometry";

interface ImageAnnotationSvgOverlayProps {
  svgRef: RefObject<SVGSVGElement | null>;
  naturalSize: NaturalImageSize;
  annotations: readonly ImageAnnotation[];
  selectedId: string | null;
  interactive: boolean;
}

// Renders one annotation primitive (pen, arrow, rectangle, ellipse, or text).
function AnnotationPrimitive({ annotation }: { annotation: ImageAnnotation }) {
  const { points, tool, color, strokeWidth, text } = annotation;
  const start = points[0];
  const end = points.at(-1);
  if (!start || !end) return null;

  if (tool === "text") {
    return (
      <text
        x={start.x}
        y={start.y}
        fill={color}
        stroke="none"
        fontFamily="sans-serif"
        fontSize={strokeWidth * 6}
        dominantBaseline="hanging"
      >
        {text}
      </text>
    );
  }

  if (tool === "rectangle") {
    return (
      <rect
        x={Math.min(start.x, end.x)}
        y={Math.min(start.y, end.y)}
        width={Math.abs(end.x - start.x)}
        height={Math.abs(end.y - start.y)}
      />
    );
  }

  if (tool === "ellipse") {
    const x = Math.min(start.x, end.x);
    const y = Math.min(start.y, end.y);
    const w = Math.abs(end.x - start.x);
    const h = Math.abs(end.y - start.y);
    return <ellipse cx={x + w / 2} cy={y + h / 2} rx={w / 2} ry={h / 2} />;
  }

  if (tool === "arrow") {
    const angle = Math.atan2(end.y - start.y, end.x - start.x);
    const headLen = strokeWidth * 4;
    const wing1X = end.x - headLen * Math.cos(angle - 0.5);
    const wing1Y = end.y - headLen * Math.sin(angle - 0.5);
    const wing2X = end.x - headLen * Math.cos(angle + 0.5);
    const wing2Y = end.y - headLen * Math.sin(angle + 0.5);
    return (
      <path
        d={`M${start.x},${start.y} L${end.x},${end.y} M${wing1X},${wing1Y} L${end.x},${end.y} L${wing2X},${wing2Y}`}
      />
    );
  }

  if (points.length === 1) {
    return (
      <circle
        cx={start.x}
        cy={start.y}
        r={strokeWidth / 2}
        fill={color}
        stroke="none"
      />
    );
  }

  return <polyline points={points.map((p) => `${p.x},${p.y}`).join(" ")} />;
}

// Overlays crisp vector annotations on top of the lightbox `<img>` using natural pixel space.
export function ImageAnnotationSvgOverlay({
  svgRef,
  naturalSize,
  annotations,
  selectedId,
  interactive,
}: ImageAnnotationSvgOverlayProps) {
  const viewWidth = Math.max(1, naturalSize.width);
  const viewHeight = Math.max(1, naturalSize.height);

  return (
    <svg
      ref={svgRef}
      data-testid="image-annotation-svg-overlay"
      aria-hidden="true"
      viewBox={`0 0 ${viewWidth} ${viewHeight}`}
      xmlns="http://www.w3.org/2000/svg"
      className={
        interactive
          ? "pointer-events-none absolute inset-0 size-full overflow-visible"
          : "pointer-events-none absolute inset-0 size-full overflow-visible [&_*]:pointer-events-none"
      }
    >
      {annotations.map((annotation) => {
        const bounds =
          selectedId === annotation.id
            ? computeAnnotationBounds(annotation)
            : null;
        return (
          <g
            key={annotation.id}
            data-annotation-id={annotation.id}
            data-annotation-tool={annotation.tool}
            stroke={annotation.color}
            fill="none"
            strokeWidth={annotation.strokeWidth}
            strokeLinecap="round"
            strokeLinejoin="round"
            style={{ pointerEvents: interactive ? "visiblePainted" : "none" }}
          >
            <AnnotationPrimitive annotation={annotation} />
            {bounds && (
              <g data-annotation-selection="" pointerEvents="none">
                <rect
                  x={bounds.x}
                  y={bounds.y}
                  width={bounds.width}
                  height={bounds.height}
                  stroke="currentColor"
                  className="text-background"
                  strokeWidth={3}
                  vectorEffect="non-scaling-stroke"
                />
                <rect
                  x={bounds.x}
                  y={bounds.y}
                  width={bounds.width}
                  height={bounds.height}
                  stroke="currentColor"
                  className="text-foreground"
                  strokeDasharray="4 4"
                  strokeWidth={1.5}
                  vectorEffect="non-scaling-stroke"
                />
              </g>
            )}
          </g>
        );
      })}
    </svg>
  );
}
