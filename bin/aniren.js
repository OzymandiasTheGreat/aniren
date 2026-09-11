#! /usr/bin/env node
import { spawn } from "node:child_process"
import fs from "node:fs/promises"
import path from "node:path"
import { URL, pathToFileURL } from "node:url"
import getMimeType from "get-mime-type"
import { arg, bail, command, flag, summary } from "paparam"
import { chromium } from "playwright"
import PNG from "@pdf-lib/upng"
import sharp from "sharp"
import pkg from "../package.json" with { type: "json" }

const png = PNG.default

const OUTPUT_FORMAT = ["image/webp", "image/png", "image/gif"]
const DEFAULT_DIMENSIONS = "1280x720"
const DEFAULT_FPS = "30"
const COLOR_SCHEMES = ["light", "dark"]
const INTEGER_REGEX = /^\d+$/
const FLOAT_REGEX = /^\d+(?:\.\d+)?$/

const cmd = command(
  pkg.name,
  summary(pkg.description),
  arg("<input>", "The path to the file to render"),
  arg("<output>", "Where to write the resulting image"),
  flag(
    "--duration|-d <duration>",
    `The duration in seconds of the input animation.
    If this flag isn't specified or is 0 the output will be static`,
  ),
  flag(
    "--viewport|-v [dimensions]",
    `The viewport dimensions for rendering input.
    This will also be the resolution of the output.
    If a single value is given, it'll be used for both width and height`,
  ).default(DEFAULT_DIMENSIONS),
  flag(
    "--frames-per-second|-f [frame-rate]",
    `The frame rate of the output image in frames per second`,
  ).default(DEFAULT_FPS),
  flag(
    "--color-scheme|-c [light|dark]",
    `The color scheme to render the input with.
    If the input does not use media queries, this has no effect`,
  )
    .choices(COLOR_SCHEMES)
    .default(COLOR_SCHEMES[0]),
  flag(
    "--lossless|-l",
    `Wether the output should be lossless.
    Setting this speeds things up, but produces significantly larger images.
    Doesn't apply to GIF and static PNG`,
  ).default(false),
  flag(
    "--quality|-q [quality]",
    `The quality of the output, from 1 to 100.
    Lower values are faster and produce smaller images, but there may be visual artifacts.
    Only applies to WEBP and static PNG`,
  ).default(80),
  flag(
    "--palette|-p [number-of-colors]",
    `The number of colors to use for the output, between 2 and 256.
    Lower values are faster and produce smaller images, but visual quality may suffer.
    Ignored if --lossless is specified.
    Doesn't apply to WEBP`,
  ).default(256),
  flag(
    "--effort|-e [cpu-effort]",
    `The CPU effort to use for compression, from 1 to 6 for WEBP and 1 to 10 for GIF and static PNG.
    Lower values are faster, but produce larger images.
    Doesn't apply to animated PNG`,
  ).default(4),
  flag("--debug", "Print error stack traces").default(false),
  bail(bailer),
  runner,
)

const app = cmd.parse()

async function runner({ args, flags }) {
  let browser = null

  try {
    const input = URL.canParse(args.input) ? args.input : pathToFileURL(args.input).href
    const mime = getMimeType(args.output)
    const output = path.resolve(process.cwd(), args.output)

    if (!OUTPUT_FORMAT.includes(mime)) {
      throw new Error(
        `Unsupported output format: "${mime}". Supported formats are: ${OUTPUT_FORMAT.map(JSON.stringify).join(", ")}.`,
      )
    }

    const { width, height } = parseViewport(flags.viewport)
    const duration = flags.duration && parseDuration(flags.duration)
    const animated = duration > 0
    const colorScheme = flags.colorScheme
    const lossless = flags.lossless
    const quality = parseInteger(flags.quality, 1, 100, "Quality")
    const colors = parseInteger(flags.palette, 2, 256, "Palette (number of colors)")
    const effort = parseInteger(flags.effort, 1, 10, "CPU effort")
    const interval = 1_000 / parseInteger(flags.framesPerSecond, 1, 60, "Frames per second")

    let buffer = null

    browser = await chromium.launch()

    const page = await browser.newPage({ colorScheme, viewport: { width, height } })

    await page.goto(input, { waitUntil: "domcontentloaded" })

    if (animated) {
      const frames = []
      const delay = []

      let wait = 0

      for (let i = 0; i < duration; ) {
        if (wait) await page.waitForTimeout(wait)

        const start = Date.now()

        frames.push(await page.screenshot({ type: "png", omitBackground: true }))

        const elapsed = Date.now() - start

        i += Math.max(interval, wait + elapsed)

        wait = Math.max(0, interval - elapsed)

        delay.push(Math.max(Math.floor(interval), elapsed))
      }

      const image =
        mime === "image/png"
          ? frames.map((frame) => png.decode(frame.buffer).data)
          : sharp(frames, { join: { animated: true } })

      switch (mime) {
        case "image/webp": {
          buffer = await image.webp({ delay, lossless, quality, effort }).toBuffer()
          break
        }
        case "image/gif": {
          buffer = await image.gif({ delay, colors, effort }).toBuffer()
          break
        }
        case "image/png": {
          buffer = Buffer.from(png.encode(image, width, height, lossless ? 0 : colors, delay))
          break
        }
        default: {
          throw new Error(`Shouldn't happen! Unknown format: "${mime}"`)
        }
      }
    } else {
      const frame = await page.screenshot({
        animations: "disabled",
        type: "png",
        omitBackground: true,
      })
      const image = sharp(frame)

      switch (mime) {
        case "image/webp": {
          buffer = await image.webp({ lossless, quality, effort }).toBuffer()
          break
        }
        case "image/gif": {
          buffer = await image.gif({ colors, effort }).toBuffer()
          break
        }
        case "image/png": {
          buffer = await image.png({ quality, colors, effort }).toBuffer()
          break
        }
        default: {
          throw new Error(`Shouldn't happen! Unknown format: "${mime}"`)
        }
      }
    }

    if (!buffer) {
      throw new Error(`Failed to encode output image`)
    }

    await fs.writeFile(output, buffer)
  } catch (err) {
    if (flags.debug) console.error(`⛔️ ${err.stack}`)
    else console.error(`⛔️ ${err.message}`)
    process.exit(1)
  } finally {
    await browser?.close()
  }
}

function parseViewport(viewport) {
  if (!isNaN(viewport)) {
    const val = Number(viewport);
    return { width: val, height: val };
  }
  const dimensions = String(viewport).toLowerCase().split("x");
  if (dimensions.length === 1) {
    const val = parseInt(dimensions[0], 10);
    return { width: val, height: val };
  }
  const width = parseInt(dimensions[0], 10);
  const height = parseInt(dimensions[1], 10);
  return { width, height };
}

function parseDuration(duration) {
  const float = parseFloat(duration)

  if (!FLOAT_REGEX.test(duration) || Number.isNaN(float)) {
    throw new Error(
      `Invalid duration. Duration must be a valid number in seconds, e.g. "3" or "5.75". Got "${duration}" instead.`,
    )
  }

  return float * 1_000
}

function parseInteger(int, min, max, option) {
  if (!INTEGER_REGEX.test(int)) {
    throw new Error(`${option} must be a positive integer. Got "${int}" instead.`)
  }

  const value = parseInt(int)

  if (value < min || value > max) {
    throw new Error(`${option} must be between ${min} and ${max}. Got ${value} instead.`)
  }

  return value
}

async function install_browser(cwd) {
  return new Promise((resolve, reject) => {
    const installer = spawn(
      "npx",
      ["playwright", "install", "--with-deps", "--only-shell", "chromium"],
      {
        cwd: process.cwd(),
        stdio: "inherit",
      },
    )

    installer.on("error", reject)
    installer.on("exit", (status) => {
      if (status) {
        return reject(
          new Error(
            `Failed to install headless browser. Process exited with status code ${status}.`,
          ),
        )
      }

      resolve()
    })
  })
}

function bailer({
  command: {
    flags: { debug },
    args,
  },
  arg,
  flag,
  reason,
  err,
}) {
  if (arg) {
    console.error(
      `⛔️ ${reason}: Invalid positional arguments supplied:`
        + Object.entries(args)
          .map(([k, v]) => `\n\t${k}: "${v}"`)
          .join("")
        + `\n\tunknown: "${arg.value}"`,
    )
  }
  if (flag) {
    console.error(
      `⛔️ ${reason}: The value for the flag "${flag.long ? "--" : "-"}${flag.name}" is invalid`,
    )
  }
  if (err) {
    console.error(`⛔️ Error processing arguments:\n${debug ? reason : err.message}`)
  }
  process.exit(1)
}
