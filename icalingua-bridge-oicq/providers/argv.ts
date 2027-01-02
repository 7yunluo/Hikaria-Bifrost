import minimist from 'minimist'

type Args = {
    config?: string
    data?: string
    'verify-only'?: boolean
}

export default minimist(process.argv, {
    string: ['config', 'data'],
    boolean: ['verify-only'],
    alias: {
        c: 'config',
        d: 'data',
    },
}) as Args
