// GSAP from npm, exposed the way the landing scripts expect it (they were written as classic scripts).
import gsap from "gsap";
import { ScrollTrigger } from "gsap/ScrollTrigger";
import { SplitText } from "gsap/SplitText";
Object.assign(window, { gsap, ScrollTrigger, SplitText });
