import express from "express";

const app = express();
app.use(express.json());

app.get("/", (req, res) => {
  res.send("Đang hoạt động!");
});

app.post("/send-zalo", async (req, res) => {
    return res.json({
        success: true,
        message: "Thành công!",
        data: "result"
    });
});

const PORT = process.env.PORT || 3000;
app.listen(PORT, () => {
  console.log(`Server đang chạy tại cổng ${PORT}`);
});
