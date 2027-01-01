// The repo's workflow. The hub puts it into the program of the isolate.
declare module "factory:workflow" {
  const workflow: import("@notation/durable/runtime").WorkflowGenerator<any, any, any>;
  export default workflow;
}
