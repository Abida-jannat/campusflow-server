const dns = require("dns");
const { MongoClient, ServerApiVersion } = require("mongodb");
const config = require("./config");

// Only needed on machines whose DNS cannot resolve mongodb+srv:// addresses.
if (!config.isProduction) {
  dns.setServers(["1.1.1.1", "8.8.8.8"]);
}

const client = new MongoClient(config.mongoUri, {
  serverApi: { version: ServerApiVersion.v1, strict: true, deprecationErrors: true },
  maxPoolSize: 10,
  serverSelectionTimeoutMS: 10000,
  socketTimeoutMS: 20000,
});

let connecting = null;

/** Connects once; a failed attempt is retried on the next call (no permanently-broken state). */
function connectDb() {
  if (!connecting) {
    connecting = client
      .connect()
      .then(() => {
        console.log("Connected successfully to MongoDB Atlas!");
        return client.db(config.dbName);
      })
      .catch((err) => {
        connecting = null;
        throw err;
      });
  }
  return connecting;
}

/** Use inside request handlers:  const db = await getDb(); */
async function getDb() {
  return connectDb();
}

module.exports = { connectDb, getDb, client };
