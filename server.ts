import "dotenv/config"
import express from "express"
import helmet from "helmet"
import logger from "./utils/logger.js"

const app = express()
const PORT = process.env.PORT || 3000
app.listen(PORT,()=>{
    logger.info(`Server is now running at port ${PORT}`)
})