import '@testing-library/jest-dom/vitest'
import { cleanup, configure } from '@testing-library/react'
import { afterEach } from 'vitest'

// findBy*/waitFor default to 1 s, which a whole-App render can exceed on a busy
// machine; give them the same headroom as the test timeout.
configure({ asyncUtilTimeout: 4000 })

afterEach(() => cleanup())
