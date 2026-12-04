import type { ConnectionLineComponentProps } from "@xyflow/react";

export type WorkflowConnectionLineProps = Pick<
  ConnectionLineComponentProps,
  "fromX" | "fromY" | "toX" | "toY" | "connectionLineStyle"
>;

export function WorkflowConnectionLine({
  fromX,
  fromY,
  toX,
  toY,
  connectionLineStyle = {},
}: WorkflowConnectionLineProps) {
  const focus = "var(--color-focus)";

  return (
    <g className="workflow-connection-line">
      <path
        fill="none"
        strokeWidth={2}
        className="workflow-connection-line__path"
        style={{ ...connectionLineStyle, stroke: focus }}
        d={`M${fromX},${fromY} C ${fromX} ${toY} ${fromX} ${toY} ${toX},${toY}`}
      />
      <circle
        cx={toX}
        cy={toY}
        fill="var(--color-surface)"
        r={5}
        stroke={focus}
        strokeWidth={1.5}
        className="workflow-connection-line__endpoint"
      />
    </g>
  );
}

export default WorkflowConnectionLine;
