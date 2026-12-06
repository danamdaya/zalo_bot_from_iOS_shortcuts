import { createApp, loadConfig } from "./app.js";

let config;
try {
  config = loadConfig(process.env);
} catch (error) {
  console.error(`Cấu hình sai: ${error.message}`);
  process.exit(1);
}
for (const warning of config.warnings) console.warn(warning);

const port = Number(process.env.PORT) || 3000;
const server = createApp(config);
server.listen(port, "0.0.0.0", () => console.log(`Sẵn sàng ở cổng ${port}`));

// Render gửi SIGTERM khi deploy hoặc cho ngủ: gửi nốt tin đang dở rồi thoát.
// - Kết nối nhàn rỗi được đóng ngay; kết nối vừa trả lời xong thì được đóng ở lần quét kế tiếp
//   (không thì phải chờ hết keep-alive).
// - Máy khách treo giữa chừng (chưa gửi xong yêu cầu) sẽ chặn server.close() mãi mãi,
//   nên hết thời gian chờ thì ngắt hết để chắc chắn thoát được.
const graceMs = Number(process.env.SHUTDOWN_GRACE_MS) || 15_000;
for (const signal of ["SIGINT", "SIGTERM"]) {
  process.once(signal, () => {
    console.log(`Nhận ${signal}, đang tắt`);
    server.close(() => process.exit(0));
    setInterval(() => server.closeIdleConnections(), 250).unref();
    setTimeout(() => server.closeAllConnections(), graceMs).unref();
  });
}
