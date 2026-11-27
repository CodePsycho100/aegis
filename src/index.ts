import { createGatewayApp } from "./gateway/server.js";

const { app, port, backends } = createGatewayApp();

app.listen(port, () => {
  console.log(
    `Aegis gateway listening on port ${port}, backends=${backends.join(",")}`,
  );
});
