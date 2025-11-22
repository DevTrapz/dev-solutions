const axios = require("axios");
const testData = require("./data-webhook.json");
require("dotenv").config();

const googleCloudWebhook = {
  method: "post",
  url: process.env.GOOGLE_CLOUD_RUN_WEBHOOK,
  headers: {
    "Content-Type": "application/json",
  },
  data: testData.body,
};

async function test() {
  try {
    const { status } = await axios(googleCloudWebhook);
    console.log({ status });
  } catch (error) {
    console.error(error);
  }
}

test();
