import express from "express";
import {Zalo} from "zca-js";

const app = express();
app.use(express.json());


app.post("/send-zalo", async (req, res) => {
    const zalo = new Zalo({logging: false});
    const api = await zalo.login({
        cookie: JSON.parse(process.env.ZALO_COOKIE),
        imei: process.env.ZALO_IMEI,
        userAgent: process.env.ZALO_USER_AGENT
    });

    const result = await api.sendMessage("Hello", process.env.ZALO_THREAD_ID);

    return res.json({
        success: true,
        message: "Thành công!",
        data: result
    });
});

const PORT = process.env.PORT || 3000;
app.listen(PORT, () => {
  console.log(`Server đang chạy tại cổng ${PORT}`);
});
