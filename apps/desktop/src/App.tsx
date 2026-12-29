import { motion, useReducedMotion } from 'motion/react';
import { version } from '../package.json';
import brand from './brand.svg';
import styles from './App.module.css';

export default function App() {
  const reduceMotion = useReducedMotion();

  return (
    <main className={styles.welcome}>
      <motion.img
        src={brand}
        width={88}
        height={88}
        alt=""
        initial={reduceMotion ? false : { x: -8 }}
        animate={{ x: 0 }}
        transition={{ duration: 0.32, ease: 'easeOut' }}
      />
      <div>
        <h1>知行空间</h1>
        <p>LifeDesk {version}</p>
      </div>
    </main>
  );
}
